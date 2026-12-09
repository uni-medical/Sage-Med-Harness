// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hashEmbed,
  l2Normalize,
  cosineSimilarity,
  buildQueryText,
  retrieveTopK,
  compressSelection,
  memoryValue,
  controlledAdvantage,
  outcomeSignal,
  mergeNearDuplicates,
  manageMemory,
  distillMemory,
  createMemoryStore,
  selectContext,
  writeMemory,
  applyCredit,
  apply,
  name,
  inject,
} from './index.mjs';

test('hashEmbed is deterministic and normalized', () => {
  const a = hashEmbed('breast invasive ductal carcinoma', 64);
  const b = hashEmbed('breast invasive ductal carcinoma', 64);
  assert.deepEqual(Array.from(a), Array.from(b));
  let norm = 0;
  for (const v of a) norm += v * v;
  assert.ok(Math.abs(Math.sqrt(norm) - 1) < 1e-9);
});

test('hashEmbed rejects non-string', () => {
  assert.throws(() => hashEmbed(42), TypeError);
});

test('hashEmbed similarity follows token overlap', () => {
  const base = hashEmbed('review slide alpha desmoplasia', 512);
  const near = hashEmbed('review slide alpha desmoplasia', 512);
  const far = hashEmbed('necrosis mitosis beta', 512);
  assert.ok(cosineSimilarity(base, near) > cosineSimilarity(base, far));
});

test('l2Normalize handles zero vector', () => {
  const out = l2Normalize([0, 0, 0]);
  assert.deepEqual(Array.from(out), [0, 0, 0]);
});

test('cosineSimilarity identical vectors is 1', () => {
  const v = hashEmbed('tumor stroma', 32);
  assert.ok(Math.abs(cosineSimilarity(v, v) - 1) < 1e-9);
});

test('cosineSimilarity dimension mismatch throws', () => {
  assert.throws(() => cosineSimilarity([1, 2], [1, 2, 3]), RangeError);
});

test('buildQueryText joins parts', () => {
  assert.equal(buildQueryText({ prompt: 'P', image: 'I', gene: 'G' }), 'P : I : G');
  assert.equal(buildQueryText({}), '');
});

test('retrieveTopK returns sorted by score', () => {
  const q = hashEmbed('necrosis', 32);
  const items = [
    { id: 'a', vector: hashEmbed('necrosis', 32) },
    { id: 'b', vector: hashEmbed('mitosis', 32) },
  ];
  const top = retrieveTopK(q, items, 1);
  assert.equal(top.length, 1);
  assert.equal(top[0].item.id, 'a');
});

test('retrieveTopK k=0 returns empty', () => {
  assert.deepEqual(retrieveTopK(hashEmbed('x', 8), [{ id: 'a', vector: hashEmbed('x', 8) }], 0), []);
});

test('compressSelection respects maxChars', () => {
  const selected = [
    { item: { level: 'tip', text: 'aaaa' } },
    { item: { level: 'tip', text: 'bbbb' } },
  ];
  const out = compressSelection(selected, 12);
  assert.ok(out.length <= 12);
});

test('memoryValue multiplies factors', () => {
  assert.equal(memoryValue({ levelWeight: 2, gamma: 0.5, advantage: 3 }), 3);
});

test('controlledAdvantage computes mean difference', () => {
  assert.equal(controlledAdvantage([1, 1], [0, 0]), 1);
  assert.equal(controlledAdvantage([0.5], [0.5]), 0);
  assert.equal(controlledAdvantage([], [1]), 0);
});

test('outcomeSignal uses ground truth when present', () => {
  const s = outcomeSignal({ draft: 'abc', groundTruth: 'abc' });
  assert.ok(Math.abs(s - 1) < 1e-9);
});

test('outcomeSignal fallback bounded', () => {
  const s = outcomeSignal({ draft: 'a b a b' });
  assert.ok(s >= 0 && s <= 1);
});

test('mergeNearDuplicates merges identical text and keeps higher value', () => {
  const v = hashEmbed('same text', 32);
  const items = [
    { id: 'a', text: 'same text', vector: v, value: 1 },
    { id: 'b', text: 'same text', vector: v, value: 2 },
  ];
  const out = mergeNearDuplicates(items, 0.99);
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'b');
  assert.equal(out[0].uses, 2);
});

test('mergeNearDuplicates keeps different decisions apart', () => {
  const items = [
    { id: 'a', text: 'case: credit good case => MEMORY-CREDIT-GOOD zqgood3', vector: hashEmbed('case: credit good case => MEMORY-CREDIT-GOOD zqgood3') },
    { id: 'b', text: 'case: credit poor case => MEMORY-CREDIT-POOR zqpoor4', vector: hashEmbed('case: credit poor case => MEMORY-CREDIT-POOR zqpoor4') },
  ];
  assert.equal(mergeNearDuplicates(items, 0.95).length, 2);
});

test('manageMemory prunes stale items', () => {
  const items = [
    { id: 'a', level: 'traj', text: 'x', vector: hashEmbed('x', 16), lastSeenRun: 0, advantage: 1 },
    { id: 'b', level: 'traj', text: 'y', vector: hashEmbed('y', 16), lastSeenRun: 100, advantage: 1 },
  ];
  const out = manageMemory(items, { currentRun: 100, staleRuns: 10 });
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'b');
});

test('manageMemory merges repeated trajectories without growing', () => {
  const state = createMemoryStore({ manageEvery: 0 });
  writeMemory(state, { prompt: 'shared', image: 'img', gene: 'g1', draft: 'repeat decision', runId: 1 });
  const before = state.items.filter((it) => it.level === 'traj').length;
  writeMemory(state, { prompt: 'shared', image: 'img', gene: 'g1', draft: 'repeat decision', runId: 2 });
  const after = manageMemory(state.items, { currentRun: state.runCount });
  const afterTraj = after.filter((it) => it.level === 'traj').length;
  assert.ok(afterTraj <= before, `expected merge: before ${before}, after ${afterTraj}`);
});

test('distillMemory produces traj entry and keeps draft verbatim', () => {
  const entries = distillMemory({ prompt: 'q', draft: 'DECISION-TOKEN present', runId: 1 });
  const traj = entries.find((e) => e.level === 'traj');
  assert.ok(traj);
  assert.ok(traj.text.includes('DECISION-TOKEN present'));
});

test('distillMemory accepts explicit skill and tool records', () => {
  const entries = distillMemory({
    prompt: 'q',
    draft: 'd',
    runId: 2,
    extra: [{ level: 'skill', text: 'check consistency before finalizing' }, { level: 'tool', text: 'titan slide encoder' }],
  });
  assert.ok(entries.some((e) => e.level === 'skill'));
  assert.ok(entries.some((e) => e.level === 'tool'));
});

test('writeMemory increments run count', () => {
  const state = createMemoryStore({ manageEvery: 0 });
  writeMemory(state, { prompt: 'q', draft: 'd', runId: 1 });
  assert.equal(state.runCount, 1);
});

test('writeMemory rejects empty draft without mutating the store', () => {
  const state = createMemoryStore({ manageEvery: 0 });
  assert.throws(() => writeMemory(state, { prompt: 'q', draft: '  ' }), TypeError);
  assert.equal(state.items.length, 0);
  assert.equal(state.runCount, 0);
});

test('selectContext returns string and orders by combined query', () => {
  const state = createMemoryStore({});
  writeMemory(state, { prompt: 'shared review', image: 'alpha-image', gene: 'alpha-gene', draft: 'ALPHA decision', runId: 1 });
  writeMemory(state, { prompt: 'shared review', image: 'beta-image', gene: 'beta-gene', draft: 'BETA decision', runId: 2 });
  const gene = selectContext(state, { prompt: 'shared review', gene: 'alpha-gene' });
  const image = selectContext(state, { prompt: 'shared review', image: 'beta-image' });
  assert.equal(typeof gene, 'string');
  assert.ok(gene.indexOf('ALPHA decision') < gene.indexOf('BETA decision'), gene);
  assert.ok(image.indexOf('BETA decision') < image.indexOf('ALPHA decision'), image);
});

test('selectContext falls back to bounded TopK with no query', () => {
  const state = createMemoryStore({ topK: 1, fallbackK: 2 });
  for (let runId = 1; runId <= 5; runId += 1) {
    writeMemory(state, { prompt: `p${runId}`, draft: `decision-${runId}`, runId });
  }
  const out = selectContext(state, {});
  assert.equal(typeof out, 'string');
  assert.ok(out.length > 0);
  assert.ok(out.includes('decision-5'));
});

test('applyCredit legacy scalar outcome cannot fabricate advantage', () => {
  const state = createMemoryStore({ manageEvery: 0 });
  const entries = writeMemory(state, { prompt: 'q', draft: 'd', runId: 1 });
  const adv = applyCredit(state, { retrievedIds: [entries[0].id], notRetrievedIds: [], outcome: 1 });
  assert.equal(adv, 0);
});

test('applyCredit computes grouped controlled advantage', () => {
  const state = createMemoryStore({ manageEvery: 0 });
  const good = writeMemory(state, { prompt: 'good', draft: 'GOOD decision', runId: 1 })[0];
  const poor = writeMemory(state, { prompt: 'poor', draft: 'POOR decision', runId: 2 })[0];
  const positive = applyCredit(state, {
    retrieved: [{ id: good.id, outcome: 1 }],
    notRetrieved: [{ id: poor.id, outcome: 0 }],
  });
  assert.ok(positive > 0.5, `expected positive advantage, got ${positive}`);
  assert.equal(state.items.find((it) => it.id === good.id).advantage, positive);
  assert.ok(state.items.find((it) => it.id === good.id).gamma > 1);
  const equal = applyCredit(state, {
    retrievedIds: [good.id],
    notRetrievedIds: [poor.id],
    outcomes: { [good.id]: 0.5, [poor.id]: 0.5 },
  });
  assert.ok(Math.abs(equal) < 1e-9);
});

test('applyCredit rejects candidates without outcomes', () => {
  const state = createMemoryStore({ manageEvery: 0 });
  const entry = writeMemory(state, { prompt: 'q', draft: 'd', runId: 1 })[0];
  assert.throws(() => applyCredit(state, { retrievedIds: [entry.id], notRetrievedIds: [] }), TypeError);
});

test('apply rejects missing systemPrompt', () => {
  assert.throws(() => apply({}, {}), TypeError);
});

test('exports name and inject', () => {
  assert.equal(name, 'pathloop-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

// runtimeCheck runs inside a real DSH Profile with a real ctx.
// `role` is optional: the generated verification harness has no Entry metadata,
// so the assertion is only made when the host passes it.
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.ok(ctx && typeof ctx === 'object', 'real DSH ctx required');
  if (typeof role === 'string') assert.equal(role, 'contextMemory', 'Entry role must be contextMemory');
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', 'ctx.systemPrompt.assemble required');

  const store = ctx.pathloopMemoryStore;
  assert.ok(store, 'pathloopMemoryStore service must be provided');
  assert.ok(ctx.reflect?.props?.pathloopMemoryStore, 'service must be registered in ctx.reflect.props');

  const initial = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(initial.contexts), 'assemble must return contexts');
  const contextEntry = initial.contexts.find((entry) => entry.name === 'pathloopMemoryExperience');
  assert.ok(contextEntry, 'pathloopMemoryExperience context must be registered before any memory');
  assert.equal(typeof contextEntry.text, 'string');

  const before = store.snapshot();
  assert.ok(Array.isArray(before));

  store.write({
    prompt: 'necrosis desmoplasia', image: 'slide-1', gene: 'TP53',
    draft: 'invasive ductal carcinoma with desmoplasia', groundTruth: 'invasive ductal carcinoma', runId: 1,
  });
  const after = store.snapshot();
  assert.ok(after.length > before.length, 'write must add memory entries');
  const traj = after.find((item) => item.level === 'traj');
  assert.ok(traj, 'write must add a traj entry');
  assert.ok(traj.text.includes('invasive ductal carcinoma with desmoplasia'), 'traj keeps decision text');
  assert.ok(after.every((item) => ['traj', 'tip', 'skill', 'tool'].includes(item.level)));

  const assembled = await ctx.systemPrompt.assemble({});
  const injected = assembled.contexts.find((entry) => entry.name === 'pathloopMemoryExperience');
  assert.ok(injected && typeof injected.text === 'string');
  assert.ok(injected.text.includes('invasive ductal carcinoma'), 'assembled prompt must include memory');
  assert.match(injected.text, /reference|not instructions|do not treat/i, 'memory must be reference-only');
  assert.ok(store.snapshot().length > 0);

  const empty = store.select({ prompt: 'unrelated-token-xyz' });
  assert.equal(typeof empty, 'string');
  const pinned = store.select({});
  assert.equal(typeof pinned, 'string');
  assert.ok(pinned.includes('invasive ductal carcinoma'), 'queryless selection must fall back to TopK');

  assert.throws(() => store.write({ draft: '' }), TypeError, 'empty draft must be rejected');

  store.write({ prompt: 'necrosis', image: 'slide-1', gene: 'TP53', draft: 'invasive ductal carcinoma with desmoplasia', runId: 2 });
  const beforeManage = store.snapshot().filter((item) => item.level === 'traj').length;
  store.write({ prompt: 'necrosis', image: 'slide-1', gene: 'TP53', draft: 'invasive ductal carcinoma with desmoplasia', runId: 3 });
  store.manage();
  const afterManage = store.snapshot().filter((item) => item.level === 'traj').length;
  assert.ok(afterManage <= beforeManage, `manage must merge repeats: ${beforeManage} -> ${afterManage}`);

  const good = store.write({ prompt: 'good credit', draft: 'CREDIT-GOOD outcome', runId: 4 })[0];
  const poor = store.write({ prompt: 'poor credit', draft: 'CREDIT-POOR outcome', runId: 5 })[0];
  const positive = store.credit({ retrieved: [{ id: good.id, outcome: 1 }], notRetrieved: [{ id: poor.id, outcome: 0 }] });
  assert.equal(typeof positive, 'number');
  assert.ok(positive > 0.5);
  const equal = store.credit({ retrieved: [{ id: good.id, outcome: 0.4 }], notRetrieved: [{ id: poor.id, outcome: 0.4 }] });
  assert.ok(Math.abs(equal) < 1e-9);
}