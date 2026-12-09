// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  tokenize,
  embed,
  cosineSimilarity,
  createMemoryStore,
  renderMemoryPrompt,
  apply,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'medagent-zero-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('tokenize splits and lowercases', () => {
  assert.deepEqual(tokenize('Herpes Zoster, pain!'), ['herpes', 'zoster', 'pain']);
});

test('tokenize rejects empty', () => {
  assert.throws(() => tokenize(''), TypeError);
  assert.throws(() => tokenize(123), TypeError);
});

test('embed is deterministic and normalized', () => {
  const a = embed('herpes zoster pain');
  const b = embed('herpes zoster pain');
  assert.deepEqual(a, b);
  let norm = 0;
  for (const v of a) norm += v * v;
  assert.ok(Math.abs(Math.sqrt(norm) - 1) < 1e-9);
});

test('embed rejects bad dim', () => {
  assert.throws(() => embed('x', 0), TypeError);
  assert.throws(() => embed('x', -3), TypeError);
});

test('cosineSimilarity identity and orthogonal', () => {
  assert.ok(Math.abs(cosineSimilarity([1, 0], [1, 0]) - 1) < 1e-9);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(cosineSimilarity([0, 0], [1, 0]), 0);
});

test('cosineSimilarity rejects mismatched length', () => {
  assert.throws(() => cosineSimilarity([1], [1, 2]), TypeError);
});

test('store add and retrieve cases by similarity', () => {
  const store = createMemoryStore({ dim: 64 });
  store.addCase('diagnosis', 'blisters pain rash', 'Herpes Zoster');
  store.addCase('diagnosis', 'cough fever', 'Influenza');
  const hits = store.retrieveCases('diagnosis', 'blisters pain rash', 1);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].entry.answer, 'Herpes Zoster');
});

test('store separates tasks', () => {
  const store = createMemoryStore({ dim: 64 });
  store.addCase('examination', 'blisters pain', 'PCR test');
  assert.equal(store.retrieveCases('diagnosis', 'blisters pain', 3).length, 0);
  assert.equal(store.retrieveCases('examination', 'blisters pain', 3).length, 1);
});

test('store rejects invalid task and empty fields', () => {
  const store = createMemoryStore();
  assert.throws(() => store.addCase('unknown', 'q', 'a'), TypeError);
  assert.throws(() => store.addCase('diagnosis', '', 'a'), TypeError);
  assert.throws(() => store.addRule('diagnosis', 'r', ''), TypeError);
});

test('retrieveRules respects topK', () => {
  const store = createMemoryStore({ dim: 64 });
  store.addRule('diagnosis', 'rule A', 'blisters pain');
  store.addRule('diagnosis', 'rule B', 'blisters pain rash');
  store.addRule('diagnosis', 'rule C', 'cough fever');
  const hits = store.retrieveRules('diagnosis', 'blisters pain', 2);
  assert.equal(hits.length, 2);
});

test('renderMemoryPrompt includes sections', () => {
  const store = createMemoryStore({ dim: 64 });
  store.addCase('diagnosis', 'blisters pain', 'Herpes Zoster');
  store.addRule('diagnosis', 'age over 50 risk', 'blisters pain');
  const cases = store.retrieveCases('diagnosis', 'blisters pain', 1);
  const rules = store.retrieveRules('diagnosis', 'blisters pain', 1);
  const text = renderMemoryPrompt({
    task: 'diagnosis',
    instruction: 'You are a dermatologist',
    patientInfo: 'age 55',
    candidates: ['A', 'B'],
    cases,
    rules,
  });
  assert.match(text, /task=diagnosis/);
  assert.match(text, /Herpes Zoster/);
  assert.match(text, /age over 50 risk/);
  assert.match(text, /Candidate Choices: A \| B/);
});

test('apply registers service and prompt section', () => {
  const provided = {};
  const sections = [];
  const ctx = {
    provide(key, value) { provided[key] = value; },
    systemPrompt: {
      section(spec) { sections.push(spec); },
    },
  };
  const svc = apply(ctx, { dim: 64, topCases: 1, topRules: 1 });
  assert.ok(provided['medagent-zero-memory/memory']);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'medagent-zero-memory/retrieved-memory');
  assert.equal(sections[0].interpolate, false);
  svc.setContext({ task: 'diagnosis', query: 'blisters pain', patientInfo: 'age 55' });
  svc.recordSuccess('diagnosis', 'blisters pain', 'Herpes Zoster');
  const text = sections[0].text();
  assert.match(text, /Herpes Zoster/);
  assert.match(text, /age 55/);
});

test('apply rejects bad config', () => {
  const ctx = { provide() {}, systemPrompt: { section() {} } };
  assert.throws(() => apply(ctx, { topCases: 0 }), TypeError);
  assert.throws(() => apply(ctx, { minSimilarity: 'x' }), TypeError);
});

function resolveService(ctx) {
  let svc;
  if (typeof ctx.get === 'function') {
    try {
      svc = ctx.get('medagent-zero-memory/memory');
    } catch {
      svc = undefined;
    }
  }
  if (!svc) svc = ctx['medagent-zero-memory/memory'];
  return svc;
}

function assembledText(assembled) {
  return [
    ...(assembled.sections || []).map((s) => s.text),
    ...(assembled.contexts || []).map((c) => c.text),
  ].join('\n');
}

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1;
}

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'real DSH context required');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'systemPrompt service required');

  // Resolve the installed service from the live profile. Never call apply()
  // here: the host has already loaded this Plugin and owns the registration.
  const svc = resolveService(ctx);
  assert.ok(svc, 'installed medagent-zero-memory/memory service must be reachable from the live context');
  for (const method of ['setContext', 'getContext', 'recordSuccess', 'recordValidatedRule', 'retrieve', 'render']) {
    assert.equal(typeof svc[method], 'function', `memory service must expose ${method}()`);
  }

  const fresh = svc.retrieve('zorbaxin quellium unseen self-check query');
  assert.deepEqual(fresh, { cases: [], rules: [] }, 'retrieval before any recorded case must be empty');

  const question = 'selfcheck vesicular rash pain dermatome';
  const answer = 'SELFCHECK-CASE-ANSWER-MARKER';
  const rule = 'SELFCHECK-VALIDATED-RULE-MARKER';
  svc.recordSuccess('diagnosis', question, answer);
  svc.recordValidatedRule('diagnosis', rule, question);
  svc.setContext({
    task: 'diagnosis',
    query: question,
    instruction: 'SELFCHECK-INSTRUCTION-MARKER',
    patientInfo: 'SELFCHECK-PATIENT-MARKER',
    candidates: ['SELFCHECK-CANDIDATE-MARKER', 'Other'],
  });

  const hit = svc.retrieve();
  assert.equal(hit.cases.length, 1, 'exact case must be retrieved');
  assert.equal(hit.cases[0].entry.answer, answer);
  assert.ok(Math.abs(hit.cases[0].score - 1) < 1e-6, 'exact query must score 1');
  assert.equal(hit.rules.length, 1, 'exact rule must be retrieved');
  assert.equal(hit.rules[0].entry.rule, rule);

  const assembled = await ctx.systemPrompt.assemble({});
  const text = assembledText(assembled);
  for (const marker of [answer, rule, 'SELFCHECK-INSTRUCTION-MARKER', 'SELFCHECK-PATIENT-MARKER', 'SELFCHECK-CANDIDATE-MARKER']) {
    assert.ok(text.includes(marker), `assembled prompt must contain ${marker}`);
    assert.equal(countOccurrences(text, marker), 1, `${marker} must appear exactly once in the assembled prompt`);
  }
  assert.match(text, /task\s*[:=]\s*diagnosis/i);

  // Empty-query path: no cases or rules are reused when the task input is absent.
  svc.setContext({ query: '' });
  const empty = svc.retrieve();
  assert.deepEqual(empty, { cases: [], rules: [] }, 'empty query must not retrieve stored memory');
  const controlText = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(!controlText.includes(answer), 'case answer must not leak into a prompt without a query');
  assert.ok(!controlText.includes(rule), 'rule must not leak into a prompt without a query');

  // Rejection paths.
  assert.throws(() => svc.setContext({ task: 'not-a-task' }), TypeError);
  assert.throws(() => svc.recordSuccess('diagnosis', 'q', '   '), TypeError);
  assert.throws(() => svc.recordValidatedRule('diagnosis', '', 'q'), TypeError);
}