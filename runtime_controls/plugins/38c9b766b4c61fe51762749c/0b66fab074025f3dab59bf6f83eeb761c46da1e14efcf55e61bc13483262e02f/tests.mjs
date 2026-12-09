// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  NAME,
  PREFIX,
  DEFAULTS,
  normalizeConfig,
  ngramVector,
  cosineSimilarity,
  textSimilarity,
  buildDialogueKey,
  describeOuterContext,
  createMemoryStore,
  dedupeQuestions,
  selectMostRelevant,
  needsRegeneration,
  planQuestionStep,
  apply,
} from './index.mjs';

test('name and prefix are stable and unique', () => {
  assert.equal(NAME, 'clarity-ctx-memory');
  assert.equal(PREFIX, 'clarityCtxMemory');
});

test('normalizeConfig applies defaults', () => {
  const cfg = normalizeConfig(undefined);
  assert.equal(cfg.reuseSimilarity, 0.965);
  assert.equal(cfg.dedupeSimilarity, 0.86);
  assert.equal(cfg.maxMemories, 256);
  assert.equal(cfg.ngramSize, 3);
});

test('normalizeConfig rejects out-of-range similarity', () => {
  assert.throws(() => normalizeConfig({ reuseSimilarity: 1.5 }), RangeError);
  assert.throws(() => normalizeConfig({ dedupeSimilarity: -0.1 }), RangeError);
});

test('normalizeConfig rejects dedupe above reuse', () => {
  assert.throws(() => normalizeConfig({ reuseSimilarity: 0.5, dedupeSimilarity: 0.9 }), RangeError);
});

test('normalizeConfig rejects non-integer maxMemories', () => {
  assert.throws(() => normalizeConfig({ maxMemories: 0 }), RangeError);
  assert.throws(() => normalizeConfig({ maxMemories: 2.5 }), RangeError);
});

test('cosineSimilarity of identical vectors is 1', () => {
  const a = ngramVector('headache pain', 3);
  const b = ngramVector('headache pain', 3);
  assert.equal(cosineSimilarity(a, b), 1);
});

test('cosineSimilarity of disjoint vectors is 0', () => {
  const a = ngramVector('abc', 3);
  const b = ngramVector('xyz', 3);
  assert.equal(cosineSimilarity(a, b), 0);
});

test('cosineSimilarity rejects non-Map input', () => {
  assert.throws(() => cosineSimilarity({}, new Map()), TypeError);
});

test('textSimilarity is symmetric', () => {
  const s1 = textSimilarity('severe headache', 'headache severe', 3);
  const s2 = textSimilarity('headache severe', 'severe headache', 3);
  assert.ok(Math.abs(s1 - s2) < 1e-12);
});

test('buildDialogueKey composes three identifiers', () => {
  const key = buildDialogueKey({ UserId: 'u1', SessionId: 's1', ClientId: 'c1' });
  assert.equal(key, 'u1::s1::c1');
});

test('buildDialogueKey rejects missing identifiers', () => {
  assert.throws(() => buildDialogueKey({ UserId: 'u1', SessionId: 's1' }), TypeError);
  assert.throws(() => buildDialogueKey(null), TypeError);
});

test('describeOuterContext includes age and sex', () => {
  const text = describeOuterContext({ Age: 21, Sex: true, UserId: 'u', SessionId: 's', ClientId: 'c' });
  assert.ok(text.includes('age=21'));
  assert.ok(text.includes('sex=true'));
  assert.ok(text.includes('dialogue=u::s::c'));
});

test('describeOuterContext truncates long output', () => {
  const text = describeOuterContext({ Age: 21, Sex: false, UserId: 'u'.repeat(50), SessionId: 's', ClientId: 'c' }, 10);
  assert.ok(text.length <= 11);
});

test('memory store reuses entry above reuse threshold', () => {
  const store = createMemoryStore({ reuseSimilarity: 0.9 });
  store.write({ text: 'I have a severe headache', questions: ['Where is the pain?'] });
  const found = store.search('I have a severe headache');
  assert.equal(found.hit, true);
  assert.equal(found.entry.questions[0], 'Where is the pain?');
});

test('memory store misses below reuse threshold', () => {
  const store = createMemoryStore({ reuseSimilarity: 0.99 });
  store.write({ text: 'I have a severe headache', questions: ['Where is the pain?'] });
  const found = store.search('completely unrelated text about weather');
  assert.equal(found.hit, false);
  assert.equal(found.entry, null);
});

test('memory store evicts least recently used beyond capacity', () => {
  const store = createMemoryStore({ maxMemories: 2 });
  store.write({ text: 'alpha one' });
  store.write({ text: 'beta two' });
  store.search('alpha one');
  store.write({ text: 'gamma three' });
  assert.equal(store.size(), 2);
  const beta = store.search('beta two', { threshold: 0.99 });
  assert.equal(beta.hit, false);
});

test('memory store rejects empty text', () => {
  const store = createMemoryStore();
  assert.throws(() => store.write({ text: '   ' }), TypeError);
});

test('dedupeQuestions removes near-duplicates of prior questions', () => {
  const kept = dedupeQuestions(
    ['Where is the pain located?', 'How intense is the pain?'],
    ['Where is the pain located?'],
    { threshold: 0.86 },
  );
  assert.deepEqual(kept, ['How intense is the pain?']);
});

test('dedupeQuestions removes duplicates among candidates', () => {
  const kept = dedupeQuestions(['Any nausea?', 'Any nausea?'], [], { threshold: 0.86 });
  assert.equal(kept.length, 1);
});

test('dedupeQuestions rejects non-array candidates', () => {
  assert.throws(() => dedupeQuestions('nope', []), TypeError);
});

test('selectMostRelevant picks highest score', () => {
  const picked = selectMostRelevant(['a', 'b', 'c'], { a: 0.2, b: 0.9, c: 0.5 });
  assert.equal(picked.question, 'b');
  assert.equal(picked.score, 0.9);
});

test('selectMostRelevant returns null for empty candidates', () => {
  assert.equal(selectMostRelevant([], {}), null);
});

test('needsRegeneration flags missing outputs', () => {
  const result = needsRegeneration(['ok', '', 'fine'], 3);
  assert.equal(result.complete, false);
  assert.deepEqual(result.missing, [1]);
});

test('needsRegeneration reports complete outputs', () => {
  const result = needsRegeneration(['a', 'b'], 2);
  assert.equal(result.complete, true);
  assert.deepEqual(result.missing, []);
});

test('planQuestionStep uses cache when similarity is high', () => {
  const store = createMemoryStore({ reuseSimilarity: 0.9 });
  store.write({ text: 'I have a severe headache', questions: ['Where is the pain?'] });
  const plan = planQuestionStep({ message: 'I have a severe headache', candidates: ['x'] }, store, { reuseSimilarity: 0.9 });
  assert.equal(plan.source, 'cache');
  assert.equal(plan.question, 'Where is the pain?');
});

test('planQuestionStep generates when cache misses', () => {
  const store = createMemoryStore({ reuseSimilarity: 0.99 });
  const plan = planQuestionStep(
    { message: 'unrelated weather question', candidates: ['Any nausea?', 'Any nausea?', 'How long?'], scores: { 'Any nausea?': 0.4, 'How long?': 0.8 } },
    store,
    { reuseSimilarity: 0.99 },
  );
  assert.equal(plan.source, 'generated');
  assert.equal(plan.question, 'How long?');
  assert.equal(plan.candidates.length, 2);
});

test('apply registers prefixed prompt section and context', () => {
  const sections = [];
  const contexts = [];
  const provided = {};
  const ctx = {
    provide(key, value) { provided[key] = value; },
    systemPrompt: {
      section(def) { sections.push(def); },
      context(def) { contexts.push(def); },
    },
  };
  const service = apply(ctx, {});
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, `${PREFIX}.policy`);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, `${PREFIX}.dialogue`);
  assert.ok(provided[`${PREFIX}Service`]);
  assert.equal(service.size(), 0);
});

test('apply context text reflects recorded session state', () => {
  const contexts = [];
  const ctx = {
    provide() {},
    systemPrompt: {
      section() {},
      context(def) { contexts.push(def); },
    },
  };
  const service = apply(ctx, {});
  service.setOuterContext('s1', { Age: 40, Sex: false, UserId: 'u', SessionId: 's1', ClientId: 'c' });
  service.remember('s1', { text: 'chest pain', questions: ['Does it radiate?'] });
  const text = contexts[0].text();
  assert.ok(text.includes('age=40'));
  assert.ok(text.includes('chest pain'));
  assert.ok(text.includes('Does it radiate?'));
});

function makeToken(index) {
  let x = (index + 1) * 2654435761 >>> 0;
  let out = '';
  for (let i = 0; i < 12; i += 1) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out += x.toString(36).padStart(7, '0').slice(-6);
  }
  return out;
}

/**
 * The plugin is already installed in the host profile that runs this probe, so the
 * registered instance must be read from the real service registry. Calling apply()
 * on the live ctx would provide the same service twice, which Cordis rejects.
 */
function installedService(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'real ctx.reflect.get is required');
  const service = ctx.reflect.get(`${PREFIX}Service`);
  assert.ok(service, `the installed plugin must register ${PREFIX}Service on the real host`);
  for (const method of ['setOuterContext', 'getOuterContext', 'remember', 'recall', 'planQuestion', 'describe', 'size', 'clear']) {
    assert.equal(typeof service[method], 'function', `service.${method} must be callable on the installed instance`);
  }
  assert.ok(service.config && typeof service.config === 'object', 'service.config must expose the active thresholds');
  return service;
}

export async function runtimeCheck(ctx, assert, meta) {
  assert.ok(ctx, 'runtime ctx is required');
  assert.ok(ctx.systemPrompt, 'systemPrompt service is required');
  const service = installedService(ctx, assert);
  assert.equal(service.config.reuseSimilarity, DEFAULTS.reuseSimilarity, 'installed reuse threshold must be the default');
  assert.equal(service.config.dedupeSimilarity, DEFAULTS.dedupeSimilarity, 'installed dedupe threshold must be the default');
  assert.equal(service.config.maxMemories, DEFAULTS.maxMemories, 'installed capacity must be the default');

  service.clear();

  // Empty state must still be assembled through the real systemPrompt registry.
  const emptyAssembly = await ctx.systemPrompt.assemble({});
  assert.ok(
    (emptyAssembly.contexts || []).some((entry) => typeof entry.text === 'string' && entry.text.includes('No dialogue context recorded yet.')),
    'the registered context must be visible through the real assemble() service',
  );

  const dialogueKey = service.setOuterContext('runtime-session', {
    Age: 33,
    Sex: true,
    UserId: 'runtime-user',
    SessionId: 'runtime-session',
    ClientId: 'runtime-client',
  });
  assert.equal(dialogueKey, 'runtime-user::runtime-session::runtime-client');
  assert.equal(service.getOuterContext('runtime-session').Age, 33, 'outer context must be retained by session');

  service.remember('runtime-session', {
    text: 'patient reports persistent cough for two weeks',
    questions: ['Is the cough productive?'],
  });

  const recall = service.recall('patient reports persistent cough for two weeks');
  assert.equal(recall.hit, true, 'identical text must hit the default reuse threshold');
  assert.equal(recall.entry.questions[0], 'Is the cough productive?');

  // Strict greater-than: a near text scores above the default but below a stricter request.
  const near = service.recall('patient reports persistent cough for two weeks x');
  assert.equal(near.hit, true, 'near-identical text must reuse above the default threshold');
  assert.ok(near.score > DEFAULTS.reuseSimilarity && near.score < 1, 'near-hit score must sit between the default threshold and 1');
  const strictMiss = service.recall('patient reports persistent cough for two weeks x', { threshold: 0.999 });
  assert.equal(strictMiss.hit, false, 'reuse is strict greater-than, so a score under the requested threshold must miss');
  assert.ok(strictMiss.score > DEFAULTS.reuseSimilarity && strictMiss.score < 0.999);
  assert.equal(service.recall('patient reports persistent cough for two weeks', { dialogueKey: 'other::session::client' }).hit, false, 'a foreign dialogue key must not reuse the memory');

  const plan = service.planQuestion('runtime-session', {
    message: 'patient reports persistent cough for two weeks',
    candidates: ['Is the cough productive?', 'Any fever?'],
  });
  assert.equal(plan.source, 'cache');
  assert.equal(plan.question, 'Is the cough productive?');

  const missPlan = service.planQuestion('runtime-session', {
    message: 'unrelated administrative question about billing',
    candidates: ['Any fever?', 'Any fever?', 'Any weight loss?'],
    scores: { 'Any fever?': 0.3, 'Any weight loss?': 0.7 },
  });
  assert.equal(missPlan.source, 'generated');
  assert.equal(missPlan.question, 'Any weight loss?');
  assert.equal(missPlan.candidates.filter((q) => q === 'Any fever?').length, 1, 'duplicate candidates must be reduced to one');

  const assembled = await ctx.systemPrompt.assemble({});
  const dialogueContext = (assembled.contexts || []).find(
    (entry) => typeof entry.text === 'string' && entry.text.includes('runtime-user::runtime-session::runtime-client'),
  );
  assert.ok(dialogueContext, 'assembled contexts must carry the dialogue identity');
  assert.ok(dialogueContext.text.includes('age=33'));
  assert.ok(dialogueContext.text.includes('sex=true'));
  assert.ok(dialogueContext.text.includes('persistent cough'));
  assert.ok(dialogueContext.text.includes('Is the cough productive?'));
  assert.ok(
    (assembled.sections || []).some((entry) => typeof entry.text === 'string' && entry.text.includes(PREFIX)),
    'the uniquely prefixed policy section must be assembled',
  );

  const invalidKey = service.setOuterContext('runtime-invalid', { Age: 1 });
  assert.equal(invalidKey, null, 'incomplete identifiers must not produce a dialogue key');
  assert.ok(service.describe('runtime-invalid').includes('age=1'), 'available fields may still be summarized');
  assert.ok(!service.describe('runtime-invalid').includes('dialogue='), 'invalid context must not claim a dialogue identity');
  assert.throws(() => service.remember('runtime-session', { text: '   ' }), TypeError);

  // Capacity + least-recently-used eviction through the live instance.
  service.clear();
  const cap = service.config.maxMemories;
  const tokens = [];
  for (let i = 0; i <= cap; i += 1) tokens.push(makeToken(i));
  assert.equal(new Set(tokens).size, tokens.length, 'eviction fixtures must be distinct');
  for (let i = 0; i < cap; i += 1) service.remember('runtime-evict', { text: tokens[i], questions: [`q${i}`] });
  assert.equal(service.size(), cap, 'capacity must be reached exactly');
  assert.equal(service.recall(tokens[0]).hit, true, 'first memory must exist before eviction');
  service.remember('runtime-evict', { text: tokens[cap], questions: ['new'] });
  assert.equal(service.size(), cap, 'writing beyond capacity must evict rather than grow');
  assert.equal(service.recall(tokens[1]).hit, false, 'least recently used memory must be evicted');
  assert.equal(service.recall(tokens[0]).hit, true, 'recently touched memory must survive');

  service.clear();
  assert.equal(service.size(), 0, 'clear must empty the live memory store');
}
