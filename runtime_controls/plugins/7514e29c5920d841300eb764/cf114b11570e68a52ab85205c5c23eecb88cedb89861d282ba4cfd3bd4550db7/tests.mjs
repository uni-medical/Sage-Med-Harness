// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  __test__,
  apply,
  inject,
  name,
} from './index.mjs';

const {
  tokenize,
  termFreq,
  buildIndex,
  queryVector,
  cosine,
  search,
  renderContext,
  createStore,
  normalizeDoc,
  isTaskMessage,
  messageText,
  DOC_CHAR_CAP,
} = __test__;

const DOCS = [
  {
    id: 'doc-apixaban',
    source: 'guideline',
    text: 'Apixaban is an oral anticoagulant prescribed after total knee arthroplasty to prevent venous thromboembolism.',
  },
  {
    id: 'doc-bicarb',
    source: 'handbook',
    text: 'Sodium bicarbonate corrects metabolic acidosis in chronic kidney disease.',
  },
  {
    id: 'doc-lipid',
    source: 'journal',
    text: 'A lipid panel is checked before starting statin therapy for secondary stroke prevention.',
  },
];

test('plugin exports the Cordis contract without importing the removed dsh/plugin package', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(typeof apply, 'function');
});

test('tokenize keeps clinical terms and drops question words', () => {
  const tokens = tokenize('Which anticoagulant should be prescribed after total knee arthroplasty?');
  assert.ok(tokens.includes('anticoagulant'));
  assert.ok(tokens.includes('arthroplasty'));
  for (const dropped of ['which', 'should', 'after']) {
    assert.ok(!tokens.includes(dropped), `expected ${dropped} to be a stopword`);
  }
  assert.deepEqual(tokenize(''), []);
  assert.deepEqual(tokenize(undefined), []);
});

test('termFreq counts repeated terms', () => {
  const tf = termFreq(['heparin', 'heparin', 'dose']);
  assert.equal(tf.get('heparin'), 2);
  assert.equal(tf.get('dose'), 1);
});

test('normalizeDoc falls back for missing ids and defaults source', () => {
  assert.equal(normalizeDoc({ id: '', text: 'x' }, 3).id, 'doc-3');
  assert.equal(normalizeDoc({}, 0).source, 'unspecified');
  assert.throws(() => normalizeDoc(null, 0), TypeError);
});

test('TF-IDF search ranks by similarity and honours topK without duplicates', () => {
  const index = buildIndex(DOCS);
  const ranked = search(index, 'apixaban knee arthroplasty', { topK: 2 });
  assert.ok(ranked.length >= 1 && ranked.length <= 2);
  assert.equal(ranked[0].id, 'doc-apixaban');
  assert.equal(typeof ranked[0].score, 'number');
  const ids = ranked.map((h) => h.id);
  assert.equal(new Set(ids).size, ids.length);

  const single = search(index, 'apixaban knee arthroplasty', { topK: 1 });
  assert.equal(single.length, 1);
});

test('cosine similarity is zero for orthogonal vectors and one for identical ones', () => {
  const index = buildIndex(DOCS);
  const apixaban = queryVector('apixaban anticoagulant arthroplasty', index.idf);
  const same = queryVector('apixaban anticoagulant arthroplasty', index.idf);
  assert.ok(Math.abs(cosine(apixaban, same) - 1) < 1e-9);
  const empty = queryVector('zzzznomatch', index.idf);
  assert.equal(cosine(empty, { vec: new Map(), norm: 0 }), 0);
});

test('search filters by source, minScore, and unknown terms', () => {
  const index = buildIndex(DOCS);
  assert.deepEqual(search(index, 'apixaban', { source: 'handbook' }), []);
  const guideline = search(index, 'apixaban', { source: 'guideline' });
  assert.equal(guideline.length, 1);
  assert.equal(guideline[0].id, 'doc-apixaban');
  assert.deepEqual(search(index, 'apixaban', { minScore: 0.999 }), []);
  assert.deepEqual(search(index, 'zzzznomatch'), []);
});

test('renderContext truncates long bodies, keeps one id occurrence, and bounds total size', () => {
  const longText = 'warfarin ' + 'x'.repeat(5000) + ' LONGTAILMARKER';
  const rendered = renderContext([{ id: 'chk-long', source: 'journal', text: longText, score: 0.5 }], 4000);
  assert.ok(rendered.includes('chk-long'));
  assert.ok(rendered.includes('warfarin'));
  assert.ok(!rendered.includes('LONGTAILMARKER'));
  assert.ok(rendered.length < 2000);
  assert.equal(rendered.split('chk-long').length - 1, 1);

  const bodyWithId = renderContext(
    [{ id: 'chk-dup', source: 'journal', text: 'chk-dup heparin dosing note', score: 0.5 }],
    4000,
  );
  assert.equal(bodyWithId.split('chk-dup').length - 1, 1);

  assert.equal(renderContext([], 4000), '');
});

test('renderContext truncates at the documented per-document cap', () => {
  const doc = { id: 'chk-cap', source: 'journal', text: 'a'.repeat(DOC_CHAR_CAP + 100), score: 0.2 };
  const rendered = renderContext([doc], 4000);
  assert.ok(rendered.includes('…'));
  const body = rendered.split('\n\n')[0].split('\n')[1];
  assert.equal(body.length, DOC_CHAR_CAP + 1);
});

test('store upsert is idempotent per id and remove is idempotent', () => {
  const store = createStore([]);
  assert.equal(store.size(), 0);
  store.upsert({ id: 'chk-a', source: 'guideline', text: 'apixaban anticoagulant' });
  store.upsert({ id: 'chk-a', source: 'guideline', text: 'apixaban anticoagulant updated' });
  assert.equal(store.size(), 1);
  const hits = store.retrieve('apixaban');
  assert.equal(hits.length, 1);
  assert.ok(hits[0].text.includes('updated'));
  assert.equal(store.remove('chk-a'), true);
  assert.equal(store.remove('chk-a'), false);
  assert.equal(store.size(), 0);
  assert.equal(store.stats().documents, 0);
});

test('store keeps deterministic ordering for equal scores', () => {
  const store = createStore([
    { id: 'chk-k2', source: 'journal', text: 'heparin dosing protocol variant' },
    { id: 'chk-k1', source: 'journal', text: 'heparin dosing protocol variant' },
  ]);
  const hits = store.retrieve('heparin');
  assert.deepEqual(hits.map((h) => h.id), ['chk-k1', 'chk-k2']);
});

test('store stats report last query, hit ids, and document count', () => {
  const store = createStore(DOCS);
  assert.equal(store.stats().documents, DOCS.length);
  assert.equal(store.stats().sources, 3);
  store.retrieve('apixaban');
  assert.equal(store.stats().lastQuery, 'apixaban');
  assert.deepEqual(store.stats().lastHitIds, ['doc-apixaban']);
  store.retrieve('zzzznomatch');
  assert.deepEqual(store.stats().lastHitIds, []);
});

test('runtime-context messages are not treated as the current task', () => {
  const task = { role: 'user', content: [{ type: 'text', text: 'apixaban?' }], source: { kind: 'user' } };
  const injected = { role: 'user', content: [{ type: 'text', text: 'reminder' }], source: { kind: 'runtime-context' } };
  assert.equal(isTaskMessage(task), true);
  assert.equal(isTaskMessage(injected), false);
  assert.equal(messageText(task), 'apixaban?');
  assert.equal(messageText({ role: 'user', text: 'plain text task' }), 'plain text task');
  assert.equal(messageText({ role: 'user', content: 'string content' }), 'string content');
  assert.equal(messageText({ role: 'user', content: [] }), '');
});

/**
 * Real-profile probe used by the admission tooling.
 *
 * It talks to the installed plugin only through real DSH services: the host
 * service registry, real agents, and the real systemPrompt assembler.  It never
 * calls `apply` and never fabricates a prompt registry, so a registration that
 * is not actually active on the host cannot pass this probe.
 */
export async function runtimeCheck(ctx, assert, meta = {}) {
  if (meta.role !== undefined) assert.equal(meta.role, 'contextMemory');

  const service = ctx.reflect.get('orderSetsRagContext');
  assert.ok(service && typeof service === 'object', 'host must expose the orderSetsRagContext service');
  for (const method of ['retrieve', 'upsert', 'remove', 'size', 'stats']) {
    assert.equal(typeof service[method], 'function', `service must provide ${method}()`);
  }
  assert.equal(typeof service.size(), 'number');

  const base = service.size();
  service.upsert({
    id: 'probe-apixaban',
    source: 'probe-guideline',
    text: 'Apixaban is an oral anticoagulant prescribed after total knee arthroplasty to prevent venous thromboembolism.',
  });
  assert.equal(service.size(), base + 1, 'upsert must add the probe document');

  const hits = service.retrieve('apixaban knee arthroplasty', { topK: 2 });
  assert.ok(Array.isArray(hits) && hits.length >= 1 && hits.length <= 2);
  assert.equal(hits[0].id, 'probe-apixaban');

  const handle = await ctx.agents.create({
    sessionId: globalThis.crypto.randomUUID(),
    meta: { cwd: process.cwd() },
  });
  assert.ok(handle && handle.agent, 'agents.create must return a real agent handle');
  try {
    handle.agent.session.append(
      'user/message',
      {
        id: globalThis.crypto.randomUUID(),
        role: 'user',
        content: [
          { type: 'text', text: 'Which anticoagulant should be prescribed after total knee arthroplasty?' },
        ],
        source: { kind: 'user' },
      },
      { surfaceOp: 'append' },
    );

    const assembled = await ctx.systemPrompt.assemble({ agent: handle.agent, scope: handle.agent });
    assert.ok(assembled && Array.isArray(assembled.sections));
    const sections = assembled.sections.filter(
      (section) => section && typeof section.name === 'string' && section.name.startsWith('orderSetsRagContext'),
    );
    assert.equal(sections.length, 1, 'the plugin must register exactly one orderSetsRagContext section');
    assert.equal(typeof sections[0].text, 'string');
    assert.ok(sections[0].text.includes('probe-apixaban'), 'a matching task must inject the relevant evidence');

    handle.agent.session.append(
      'user/message',
      {
        id: globalThis.crypto.randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: 'quux frobnicate zzzznomatch' }],
        source: { kind: 'user' },
      },
      { surfaceOp: 'append' },
    );
    const unrelated = await ctx.systemPrompt.assemble({ agent: handle.agent, scope: handle.agent });
    const unrelatedSections = unrelated.sections.filter(
      (section) => section && typeof section.name === 'string' && section.name.startsWith('orderSetsRagContext'),
    );
    assert.equal(unrelatedSections.length, 1);
    assert.equal(unrelatedSections[0].text, '', 'an unrelated task must not inject evidence');
  } finally {
    await handle.dispose();
    service.remove('probe-apixaban');
  }
  assert.equal(service.size(), base);
}