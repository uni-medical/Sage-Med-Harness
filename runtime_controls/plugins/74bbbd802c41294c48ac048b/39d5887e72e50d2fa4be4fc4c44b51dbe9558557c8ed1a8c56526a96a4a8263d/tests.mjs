// LOCKED: false
// LOCKED: false
import nodeTest from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

import {
  name,
  inject,
  apply,
  normalizeMemoryState,
  normalizeSuccessRecord,
  normalizeFailureRecord,
  normalizeRejectedRecord,
  renderMemoryText,
  renderMetadataRule,
  createMemoryStore,
} from './index.mjs';

// The unit tests must only be scheduled by the Node test runner: importing this
// module for its runtimeCheck must not run or register any test.
const underTestRunner = process.env.NODE_TEST_CONTEXT !== undefined
  || process.argv[1] === fileURLToPath(import.meta.url);
const test = (label, fn) => {
  if (underTestRunner) nodeTest(label, fn);
};

test('plugin exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.deepEqual(inject, ['systemPrompt']);
});

test('normalizeSuccessRecord rejects non-objects and empty names', () => {
  assert.equal(normalizeSuccessRecord(null), null);
  assert.equal(normalizeSuccessRecord('x'), null);
  assert.equal(normalizeSuccessRecord({}), null);
  assert.equal(normalizeSuccessRecord({ name: '   ' }), null);
});

test('normalizeSuccessRecord keeps finite p-value and drops NaN', () => {
  const a = normalizeSuccessRecord({ name: 'T1', pValue: 0.031, nullHypothesis: 'no corr' });
  assert.deepEqual(a, { name: 'T1', nullHypothesis: 'no corr', pValue: 0.031 });
  const b = normalizeSuccessRecord({ name: 'T2', pValue: Number.NaN });
  assert.equal(b.pValue, null);
  const c = normalizeSuccessRecord({ name: 'T3', pValue: Infinity });
  assert.equal(c.pValue, null);
});

test('normalizeFailureRecord and normalizeRejectedRecord behave', () => {
  assert.equal(normalizeFailureRecord({}), null);
  assert.deepEqual(normalizeFailureRecord({ name: 'F1', reason: 'missing data' }), {
    name: 'F1',
    reason: 'missing data',
  });
  assert.equal(normalizeRejectedRecord({ name: '' }), null);
  assert.deepEqual(normalizeRejectedRecord({ name: 'R1', relevanceScore: 0.6 }), {
    name: 'R1',
    score: 0.6,
    reason: '',
  });
});

test('normalizeMemoryState tolerates garbage input', () => {
  assert.deepEqual(normalizeMemoryState(null), { successes: [], failures: [], rejected: [] });
  assert.deepEqual(normalizeMemoryState({ successes: 'nope' }), {
    successes: [],
    failures: [],
    rejected: [],
  });
  const mixed = normalizeMemoryState({
    successes: [{ name: 'A', pValue: 0.5 }, null, 42],
    failures: [{ name: 'B' }],
    rejected: [{ name: 'C', relevanceScore: 0.2 }],
  });
  assert.equal(mixed.successes.length, 1);
  assert.equal(mixed.failures.length, 1);
  assert.equal(mixed.rejected.length, 1);
});

test('renderMemoryText on empty state returns a first-round hint', () => {
  const text = renderMemoryText({}, {});
  assert.match(text, /No prior falsification rounds/);
});

test('renderMemoryText includes successes, failures and rejected entries', () => {
  const text = renderMemoryText(
    {
      successes: [{ name: 'CorrTest', pValue: 0.031, nullHypothesis: 'no corr' }],
      failures: [{ name: 'OverlapTest', reason: 'duplicate index' }],
      rejected: [{ name: 'ContrastTest', relevanceScore: 0.6, reason: 'indirect' }],
    },
    {},
  );
  assert.match(text, /CorrTest/);
  assert.match(text, /p=0\.031/);
  assert.match(text, /OverlapTest/);
  assert.match(text, /duplicate index/);
  assert.match(text, /ContrastTest/);
  assert.match(text, /score=0\.6/);
});

test('renderMemoryText formats tiny p-values in scientific notation', () => {
  const text = renderMemoryText({ successes: [{ name: 'X', pValue: 8.06e-5 }] }, {});
  assert.match(text, /8\.060e-5/);
});

test('renderMemoryText respects maxEntries by keeping the tail', () => {
  const successes = [];
  for (let i = 0; i < 10; i += 1) successes.push({ name: `T${i}`, pValue: 0.5 });
  const text = renderMemoryText({ successes }, { maxEntries: 3 });
  assert.match(text, /T9/);
  assert.match(text, /T8/);
  assert.match(text, /T7/);
  assert.doesNotMatch(text, /T6/);
  assert.doesNotMatch(text, /T0/);
});

test('renderMemoryText respects maxChars budget', () => {
  const successes = [];
  for (let i = 0; i < 50; i += 1) successes.push({ name: `Test-${i}-long-name`, pValue: 0.5 });
  const text = renderMemoryText({ successes }, { maxEntries: 50, maxChars: 200 });
  assert.ok(text.length <= 200, `expected <=200 chars, got ${text.length}`);
});

test('renderMemoryText is deterministic', () => {
  const state = { successes: [{ name: 'A', pValue: 0.1 }], failures: [], rejected: [] };
  assert.equal(renderMemoryText(state, {}), renderMemoryText(state, {}));
});

test('renderMetadataRule states the isolation constraint', () => {
  const rule = renderMetadataRule();
  assert.match(rule, /metadata/);
  assert.match(rule, /must not see raw data/);
});

test('createMemoryStore records and clears entries', () => {
  const store = createMemoryStore();
  assert.equal(store.recordSuccess({ name: 'A', pValue: 0.2 }), true);
  assert.equal(store.recordSuccess({}), false);
  assert.equal(store.recordFailure({ name: 'B', reason: 'r' }), true);
  assert.equal(store.recordRejected({ name: 'C', relevanceScore: 0.4 }), true);
  const state = store.getState();
  assert.equal(state.successes.length, 1);
  assert.equal(state.failures.length, 1);
  assert.equal(state.rejected.length, 1);
  store.clear();
  assert.deepEqual(store.getState(), { successes: [], failures: [], rejected: [] });
});

test('createMemoryStore keeps the rejected relevance score across normalization', () => {
  const store = createMemoryStore();
  assert.equal(store.recordRejected({ name: 'R', relevanceScore: 0.6, reason: 'indirect' }), true);
  const state = store.getState();
  assert.equal(state.rejected[0].score, 0.6);
  assert.match(renderMemoryText(state, {}), /score=0\.6/);
});

test('apply throws without a usable ctx', () => {
  assert.throws(() => apply(null, {}), /ctx is required/);
  assert.throws(() => apply({}, {}), /systemPrompt\.section is required/);
  assert.throws(
    () => apply({ systemPrompt: { section() {} } }, {}),
    /systemPrompt\.context is required/,
  );
});

test('apply registers a section and a dynamic context', () => {
  const sections = [];
  const contexts = [];
  const provided = new Map();
  const ctx = {
    systemPrompt: {
      section(entry) {
        sections.push(entry);
      },
      context(entry) {
        contexts.push(entry);
      },
    },
    provide(key, value) {
      provided.set(key, value);
    },
  };
  const service = apply(ctx, {});
  assert.equal(sections.length, 1);
  assert.equal(contexts.length, 1);
  assert.match(sections[0].name, /^popperDesignContextMemory\./);
  assert.match(contexts[0].name, /^popperDesignContextMemory\./);
  assert.equal(typeof contexts[0].text, 'function');
  assert.equal(typeof service.recordSuccess, 'function');
  assert.ok(provided.has('popperDesignContextMemoryMemory'));
});

test('dynamic context text reflects newly recorded state', () => {
  const contexts = [];
  const ctx = {
    systemPrompt: {
      section() {},
      context(entry) {
        contexts.push(entry);
      },
    },
  };
  const service = apply(ctx, {});
  const before = contexts[0].text();
  assert.match(before, /No prior falsification rounds/);
  service.recordSuccess({ name: 'CorrTest', pValue: 0.031 });
  const after = contexts[0].text();
  assert.match(after, /CorrTest/);
  assert.notEqual(before, after);
});

test('apply honors includeMetadataRule=false', () => {
  const sections = [];
  const ctx = {
    systemPrompt: {
      section(entry) {
        sections.push(entry);
      },
      context() {},
    },
  };
  apply(ctx, { includeMetadataRule: false });
  assert.equal(sections.length, 0);
});

test('apply is idempotent and reuses the registered service', () => {
  const sections = [];
  const contexts = [];
  const provided = new Map();
  const ctx = {
    systemPrompt: {
      section(entry) {
        sections.push(entry);
      },
      context(entry) {
        contexts.push(entry);
      },
    },
    provide(key, value) {
      provided.set(key, value);
    },
    reflect: { get: (key) => provided.get(key) },
  };
  const first = apply(ctx, {});
  const second = apply(ctx, {});
  assert.equal(second, first, 're-activation must reuse the provided service');
  assert.equal(sections.length, 1, 'the section must be registered exactly once');
  assert.equal(contexts.length, 1, 'the dynamic context must be registered exactly once');
  assert.equal(provided.get('popperDesignContextMemoryMemory'), first);
});

const PREFIX = 'popperDesignContextMemory';
const SERVICE_NAME = `${PREFIX}Memory`;

function prefixed(entries) {
  return (Array.isArray(entries) ? entries : []).filter(
    (entry) => entry && typeof entry.name === 'string' && entry.name.startsWith(`${PREFIX}.`),
  );
}

/** Resolve the single plugin-prefixed system-prompt section of a real assembly. */
function singleSection(assertion, assembled) {
  const sections = prefixed(assembled && assembled.sections);
  assertion.equal(
    sections.length,
    1,
    `exactly one ${PREFIX}.* system-prompt section must be assembled, got ${sections.length}`,
  );
  assertion.equal(typeof sections[0].text, 'string', 'metadata rule section text must be a string');
  return sections[0].text;
}

/** Resolve the single plugin-prefixed dynamic context text of a real assembly. */
function singleMemoryText(assertion, assembled) {
  const contexts = prefixed(assembled && assembled.contexts);
  assertion.equal(
    contexts.length,
    1,
    `exactly one ${PREFIX}.* dynamic context must be assembled, got ${contexts.length}`,
  );
  assertion.equal(typeof contexts[0].text, 'string', 'memory context text must be a string');
  return contexts[0].text;
}

/**
 * Runtime check executed inside a real DSH profile.
 *
 * The host profile has already loaded this Entry, so the check must not call
 * `apply` again: it reads the live service provided by the loaded Entry and
 * verifies the real prompt assembly. No mock ctx is constructed here.
 */
export async function runtimeCheck(ctx, assert, meta) {
  assert.ok(ctx, 'ctx is required');
  assert.ok(ctx.systemPrompt, 'ctx.systemPrompt is required');
  assert.equal(typeof ctx.systemPrompt.assemble, 'function', 'assemble must exist');
  assert.ok(
    ctx.reflect && typeof ctx.reflect.get === 'function',
    'a real ctx.reflect.get is required to read the registered service',
  );
  if (meta && meta.role !== undefined) {
    assert.equal(meta.role, 'contextMemory', 'Entry must be checked in the contextMemory role');
  }

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, `the loaded Entry must register the live service ${SERVICE_NAME}`);
  for (const method of [
    'getState',
    'setState',
    'recordSuccess',
    'recordFailure',
    'recordRejected',
    'clear',
    'render',
  ]) {
    assert.equal(typeof service[method], 'function', `${SERVICE_NAME}.${method} must be callable`);
  }

  service.clear();

  // The metadata-isolation rule is a system-prompt section, not a context.
  const emptyAssembled = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(emptyAssembled.sections), 'sections must be an array');
  assert.ok(Array.isArray(emptyAssembled.contexts), 'contexts must be an array');
  const rule = singleSection(assert, emptyAssembled);
  assert.match(rule, /metadata/i, 'the rule must name the metadata-only boundary');
  assert.match(rule, /column/i, 'the rule must allow schema/column information');
  assert.match(rule, /example row/i, 'the rule must allow a few example rows');
  assert.match(rule, /must not see raw data/i, 'the rule must forbid raw data explicitly');
  assert.match(rule, /summary statistic/i, 'the rule must forbid summary statistics');

  const emptyText = singleMemoryText(assert, emptyAssembled);
  assert.match(emptyText, /No prior falsification rounds/);

  // One valid record of each of the three memory classes, through the live service.
  assert.equal(
    service.recordSuccess({ name: 'TissueCorrelation', pValue: 0.031, nullHypothesis: 'no corr' }),
    true,
    'a valid successful sub-hypothesis must be recorded',
  );
  assert.equal(
    service.recordFailure({ name: 'OverlapTest', reason: 'duplicate index' }),
    true,
    'a valid failed experiment must be recorded',
  );
  assert.equal(
    service.recordRejected({ name: 'ContrastTest', relevanceScore: 0.6, reason: 'indirect evidence' }),
    true,
    'a valid rejected proposal must be recorded',
  );

  const filledText = singleMemoryText(assert, await ctx.systemPrompt.assemble({}));
  assert.notEqual(filledText, emptyText, 'assembled memory must change after recording');
  assert.match(filledText, /Prior falsification rounds/);
  assert.match(filledText, /TissueCorrelation/);
  assert.match(filledText, /p=0\.031/);
  assert.match(filledText, /no corr/);
  assert.match(filledText, /OverlapTest/);
  assert.match(filledText, /duplicate index/);
  assert.match(filledText, /ContrastTest/);
  assert.match(filledText, /score=0\.6/);
  assert.match(filledText, /indirect evidence/);
  assert.match(filledText, /do not repeat/i);

  // Every assemble re-renders: a second round of records must be visible too.
  assert.equal(service.recordSuccess({ name: 'TissueCorrelationTwo', pValue: 0.0042 }), true);
  assert.equal(service.recordFailure({ name: 'OverlapTestTwo', reason: 'missing schema column' }), true);
  assert.equal(service.recordRejected({ name: 'ContrastTestTwo', relevanceScore: 0.25, reason: 'off topic' }), true);
  const twiceText = singleMemoryText(assert, await ctx.systemPrompt.assemble({}));
  assert.notEqual(twiceText, filledText, 'each assemble must re-render newly recorded memory');
  assert.match(twiceText, /TissueCorrelationTwo/);
  assert.match(twiceText, /0\.0042/);
  assert.match(twiceText, /OverlapTestTwo/);
  assert.match(twiceText, /missing schema column/);
  assert.match(twiceText, /ContrastTestTwo/);
  assert.match(twiceText, /0\.25/);
  assert.match(twiceText, /off topic/);
  const state = service.getState();
  assert.equal(state.successes.length, 2, 'both recorded successes must be retained');
  assert.equal(state.failures.length, 2, 'both recorded failures must be retained');
  assert.equal(state.rejected.length, 2, 'both recorded rejections must be retained');

  // Unusable records are refused and never pollute the assembled prompt.
  assert.equal(service.recordSuccess({}), false, 'a success without a name must be rejected');
  assert.equal(service.recordFailure({ name: '   ' }), false, 'a failure with a blank name must be rejected');
  assert.equal(service.recordRejected({}), false, 'a rejection without a name must be rejected');
  const afterInvalid = singleMemoryText(assert, await ctx.systemPrompt.assemble({}));
  assert.equal(afterInvalid, twiceText, 'rejected records must not change the assembled memory');

  // Entry-count budget: a bounded tail window, not unbounded growth.
  service.clear();
  const countToken = (index) => `CountProbe${String(index).padStart(2, '0')}`;
  for (let index = 0; index < 60; index += 1) {
    assert.equal(service.recordSuccess({ name: countToken(index), pValue: 0.5 }), true);
  }
  const countText = singleMemoryText(assert, await ctx.systemPrompt.assemble({}));
  const visible = [];
  for (let index = 0; index < 60; index += 1) {
    if (countText.includes(countToken(index))) visible.push(index);
  }
  assert.ok(visible.length > 0, 'the bounded memory must retain recent entries');
  assert.ok(visible.length < 60, 'entry-count truncation must drop older short entries');
  assert.equal(service.recordSuccess({ name: 'CountProbe60', pValue: 0.5 }), true);
  const nextCountText = singleMemoryText(assert, await ctx.systemPrompt.assemble({}));
  const nextVisible = [];
  for (let index = 0; index <= 60; index += 1) {
    if (nextCountText.includes(countToken(index))) nextVisible.push(index);
  }
  assert.match(nextCountText, /CountProbe60/, 'the newest entry must enter the bounded window');
  assert.equal(
    nextVisible.length,
    visible.length,
    'the entry-count window must stay the same size when one more record arrives',
  );
  assert.equal(
    nextCountText.includes(countToken(visible[0])),
    false,
    'the oldest entry must leave the bounded window when a newer record arrives',
  );

  // Character budget: long records exceed the budget, so the tail is cut mid-entry.
  service.clear();
  const charToken = (index) => `CharProbe${String(index).padStart(2, '0')}${'X'.repeat(148)}`;
  for (let index = 0; index < 12; index += 1) {
    assert.equal(
      service.recordSuccess({
        name: charToken(index),
        pValue: 0.5,
        nullHypothesis: 'H'.repeat(235),
      }),
      true,
    );
  }
  const charText = singleMemoryText(assert, await ctx.systemPrompt.assemble({}));
  assert.ok(charText.length <= 4000, `declared 4000-character budget must bound the text, got ${charText.length}`);
  assert.match(charText, /CharProbe00/, 'character truncation must cut the tail, not the oldest entries');
  assert.equal(charText.includes('CharProbe11'), false, 'records beyond the budget must not reach the prompt');
  assert.equal(charText.endsWith(']'), false, 'the memory must be cut mid-entry by the character budget');

  service.clear();
  assert.match(service.render(), /No prior falsification rounds/);

  return { ok: true, entryId: meta && meta.entryId, role: meta && meta.role };
}
