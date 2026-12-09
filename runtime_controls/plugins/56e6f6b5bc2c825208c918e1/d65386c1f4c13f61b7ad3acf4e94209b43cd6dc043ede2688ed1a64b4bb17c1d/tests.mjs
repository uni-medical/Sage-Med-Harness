// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  agreementScore,
  frontierBand,
  dedupTriplets,
  causalVisible,
  curateCandidates,
  createStore,
  apply,
  name,
  inject,
} from './index.mjs';

const SERVICE = 'medzero-ckaStore';
const CONTEXT_NAME = 'medzero-cka-knowledge';

test('agreementScore: majority fraction over valid mappings', () => {
  const r = agreementScore(['A', 'A', 'B', null]);
  assert.equal(r.validCount, 3);
  assert.equal(r.majority, 'A');
  assert.equal(r.score, 2 / 3);
});

test('agreementScore: no valid mapping yields zero', () => {
  const r = agreementScore([null, '', undefined]);
  assert.equal(r.validCount, 0);
  assert.equal(r.score, 0);
  assert.equal(r.majority, null);
});

test('agreementScore: rejects non-array and non-string options', () => {
  assert.throws(() => agreementScore('A'), TypeError);
  assert.throws(() => agreementScore([1]), TypeError);
});

test('frontierBand: inclusive bounds and validity requirement', () => {
  assert.equal(frontierBand(['A', 'A', 'A', 'B', 'B']).inBand, true); // 0.6
  assert.equal(frontierBand(['A', 'A', 'A', 'A', 'A']).inBand, false); // 1.0 too easy
  assert.equal(frontierBand(['A', 'B', 'C', 'D', 'E']).inBand, false); // 0.2 too hard
  assert.equal(frontierBand([null, null]).inBand, false);
  assert.equal(frontierBand(['A', 'A', 'B', 'B', 'C', 'C', 'C', 'C', 'C', 'C']).inBand, true); // 0.6
});

test('frontierBand: closed band accepts exactly smin and smax', () => {
  // 0.3 = 3/10 and 0.8 = 4/5 are both inside [0.3, 0.8].
  assert.equal(frontierBand(['A', 'A', 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']).inBand, true);
  assert.equal(frontierBand(['A', 'A', 'A', 'A', 'B']).inBand, true);
});

test('frontierBand: rejects invalid band config', () => {
  assert.throws(() => frontierBand(['A'], 0.8, 0.3), TypeError);
  assert.throws(() => frontierBand(['A'], -0.1, 0.5), TypeError);
});

test('dedupTriplets: removes duplicates and preserves order', () => {
  const out = dedupTriplets([
    { head: 'a', relation: 'r', tail: 'b' },
    { head: 'a', relation: 'r', tail: 'b' },
    { head: 'c', relation: 'r', tail: 'd' },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0].head, 'a');
  assert.equal(out[1].head, 'c');
});

test('dedupTriplets: rejects malformed triplets', () => {
  assert.throws(() => dedupTriplets([{ head: '', relation: 'r', tail: 'b' }]), TypeError);
  assert.throws(() => dedupTriplets([{ head: 'a', relation: 'r' }]), TypeError);
});

test('causalVisible: excludes current and future steps', () => {
  const base = [{ head: 'b', relation: 'r', tail: 'x' }];
  const temp = [
    { step: 0, triplets: [{ head: 't0', relation: 'r', tail: 'y' }] },
    { step: 1, triplets: [{ head: 't1', relation: 'r', tail: 'z' }] },
  ];
  const atStep1 = causalVisible(base, temp, 1);
  assert.deepEqual(atStep1.map((t) => t.head), ['b', 't0']);
  const atStep2 = causalVisible(base, temp, 2);
  assert.deepEqual(atStep2.map((t) => t.head), ['b', 't0', 't1']);
});

test('causalVisible: rejects invalid step', () => {
  assert.throws(() => causalVisible([], [], -1), TypeError);
  assert.throws(() => causalVisible([], [], 1.5), TypeError);
});

test('curateCandidates: keeps only in-band samples and dedups triplets', () => {
  const res = curateCandidates([
    { id: 'easy', mappedOptions: ['A', 'A', 'A', 'A'], triplets: [{ head: 'e', relation: 'r', tail: '1' }] },
    { id: 'ok1', mappedOptions: ['A', 'A', 'B', 'B', 'C'], triplets: [{ head: 'k', relation: 'r', tail: '1' }] },
    { id: 'ok2', mappedOptions: ['A', 'A', 'B', 'B', 'C'], triplets: [{ head: 'k', relation: 'r', tail: '1' }, { head: 'm', relation: 'r', tail: '2' }] },
    { id: 'none', mappedOptions: [null, null], triplets: [{ head: 'n', relation: 'r', tail: '3' }] },
  ]);
  assert.deepEqual(res.retained.map((r) => r.id), ['ok1', 'ok2']);
  assert.deepEqual(res.triplets.map((t) => t.head), ['k', 'm']);
});

test('createStore: temp discarded at round end, persistent survives', () => {
  const store = createStore({ smin: 0.3, smax: 0.8 });
  store.addBase([{ head: 'base', relation: 'r', tail: 'x' }]);
  store.beginRound();
  store.commitTemp([{ head: 'tmp', relation: 'r', tail: 'y' }]);
  assert.equal(store.visibleNow().length, 2);
  assert.equal(store.discardTemp(), 1);
  assert.equal(store.visibleNow().length, 1);
  const c = store.curate([
    { id: 's', mappedOptions: ['A', 'A', 'B', 'B', 'C'], triplets: [{ head: 'p', relation: 'r', tail: 'z' }] },
  ]);
  assert.equal(c.added, 1);
  assert.equal(store.persistent.length, 1);
  // Eq. (13): retrieval-visible = base ∪ persistent, both once.
  assert.deepEqual(store.visibleNow().map((t) => t.head), ['base', 'p']);
});

test('createStore: committed triplets become visible from the next step', () => {
  const store = createStore();
  store.beginRound();
  const c0 = store.commitTemp([{ head: 's0', relation: 'r', tail: 'a' }]);
  const c1 = store.commitTemp([{ head: 's1', relation: 'r', tail: 'b' }]);
  assert.equal(c0.step, 0);
  assert.equal(c1.step, 1);
  assert.equal(store.snapshot().step, 2);
  assert.deepEqual(store.visibleNow().map((t) => t.head), ['s0', 's1']);
  // The current-step exclusion itself is the pure causal rule: a bucket whose
  // step equals the processing step is not visible as its own evidence.
  const atStep2 = causalVisible([], [{ step: 2, triplets: [{ head: 's2', relation: 'r', tail: 'c' }] }], 2);
  assert.deepEqual(atStep2.map((t) => t.head), []);
});

test('createStore: visibleNow is the union of base and persistent without cross-layer duplicates', () => {
  const store = createStore();
  store.addBase([{ head: 'shared', relation: 'treats', tail: 'target' }]);
  const curation = store.curate([
    { id: 'overlap', mappedOptions: ['A', 'A', 'B', 'B', 'C'], triplets: [{ head: 'shared', relation: 'treats', tail: 'target' }] },
    { id: 'in-band', mappedOptions: ['A', 'A', 'B', 'B', 'C'], triplets: [{ head: 'curated', relation: 'supports', tail: 'evidence' }] },
  ]);
  assert.equal(curation.retained, 2);
  const heads = store.visibleNow().map((t) => t.head);
  assert.deepEqual(heads, ['shared', 'curated']);
  assert.equal(heads.filter((h) => h === 'shared').length, 1);
});

test('createStore: rejects invalid band config and invalid input', () => {
  assert.throws(() => createStore({ smin: 0.9, smax: 0.2 }), TypeError);
  const store = createStore();
  assert.throws(() => store.commitTemp('nope'), TypeError);
  assert.throws(() => store.curate([{ id: 'bad', mappedOptions: 'A', triplets: [] }]), TypeError);
});

test('createStore: renderContext lists each retrieval-visible triplet once', () => {
  const store = createStore();
  const empty = store.renderContext();
  assert.ok(empty.includes('visible knowledge: (empty)'));
  assert.match(empty, /round=0 step=0 base=0 temp=0 persistent=0/);
  assert.match(empty, /frontier band=\[0\.3,0\.8\]/);
  assert.ok(!empty.includes('persistent curated knowledge'));

  store.addBase([{ head: 'b0', relation: 'r', tail: 'x' }]);
  store.beginRound();
  store.commitTemp([{ head: 't0', relation: 'r', tail: 'y' }]);
  store.discardTemp();
  store.curate([{ id: 'in-band', mappedOptions: ['A', 'A', 'B', 'B', 'C'], triplets: [{ head: 'p0', relation: 'r', tail: 'z' }] }]);
  const text = store.renderContext();
  assert.match(text, /round=1 step=0 base=1 temp=0 persistent=1/);
  for (const head of ['b0', 'p0']) {
    assert.equal(text.split(head).length - 1, 1, `${head} must be rendered exactly once`);
  }
  assert.ok(text.includes('persistent curated knowledge'));
  assert.ok(text.includes('[persistent]'));
  assert.ok(text.includes('current step are not evidence'));
});

test('apply: registers prefixed dynamic context and reflects updates', () => {
  const registered = [];
  const provided = new Map();
  const fakeCtx = {
    systemPrompt: {
      context(spec) {
        registered.push(spec);
        return () => {};
      },
    },
    provide(key, value) {
      provided.set(key, value);
    },
  };
  const store = apply(fakeCtx, {});
  assert.equal(registered.length, 1);
  assert.equal(registered[0].name, CONTEXT_NAME);
  assert.ok(registered[0].name.startsWith('medzero-cka-'));
  assert.equal(provided.get(SERVICE), store);
  const before = registered[0].text();
  store.beginRound();
  store.commitTemp([{ head: 'h', relation: 'r', tail: 't' }]);
  const after = registered[0].text();
  assert.notEqual(before, after);
  assert.ok(after.includes('h | r | t'));
});

test('apply: is idempotent per scope instead of registering the context twice', () => {
  const registered = [];
  const provided = new Map();
  const fakeCtx = {
    systemPrompt: {
      context(spec) {
        registered.push(spec);
        return () => {};
      },
    },
    provide(key, value) {
      provided.set(key, value);
    },
  };
  const first = apply(fakeCtx, {});
  const second = apply(fakeCtx, {});
  assert.equal(second, first);
  assert.equal(registered.length, 1);
  assert.equal([...provided.keys()].filter((k) => k === SERVICE).length, 1);
});

test('apply: rejects ctx without systemPrompt.context', () => {
  assert.throws(() => apply({}, {}), TypeError);
});

test('exports: name and inject contract', () => {
  assert.equal(typeof name, 'string');
  assert.deepEqual(inject, ['systemPrompt']);
});

async function assembledContextText(ctx, assert) {
  const assembled = await ctx.systemPrompt.assemble({});
  const contexts = Array.isArray(assembled.contexts) ? assembled.contexts : [];
  const mine = contexts.filter((entry) => entry !== null && typeof entry === 'object'
    && typeof entry.name === 'string' && entry.name.startsWith('medzero-cka'));
  assert.equal(mine.length, 1, 'exactly one medzero-cka* dynamic context must be registered');
  assert.equal(typeof mine[0].text, 'string', 'assembled context text must be a string');
  return mine[0].text;
}

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function',
    'ctx.systemPrompt.assemble required');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get required');
  const store = ctx.reflect.get(SERVICE);
  assert.ok(store && typeof store.commitTemp === 'function',
    `installed plugin must expose ${SERVICE}`);
  assert.equal(typeof store.renderContext, 'function');

  // Start from the host-installed state; never apply the plugin a second time.
  const start = store.snapshot();
  store.addBase([{ head: 'runtime-base', relation: 'treats', tail: 'runtime-target' }]);
  store.beginRound();
  const committed = store.commitTemp([{ head: 'runtime-temp-0', relation: 'supports', tail: 'runtime-evidence' }]);
  assert.equal(committed.step, 0);

  const step1Text = await assembledContextText(ctx, assert);
  assert.match(step1Text, new RegExp(`round=${start.round + 1} step=1 base=${start.baseCount + 1} temp=1 persistent=${start.persistentCount}`));
  assert.ok(step1Text.includes('runtime-base'), 'base triplet must be rendered');
  assert.ok(step1Text.includes('runtime-temp-0'), 'committed temp triplet must be rendered');
  assert.match(step1Text, /frontier band=\[0\.3,0\.8\]/);
  assert.ok(step1Text.includes('current step are not evidence'));

  store.commitTemp([{ head: 'runtime-temp-1', relation: 'supports', tail: 'runtime-evidence-2' }]);
  const step2Text = await assembledContextText(ctx, assert);
  assert.match(step2Text, /step=2/);
  assert.ok(step2Text.includes('runtime-temp-1'), 'newly committed temp triplet must appear');
  const visibleHeads = store.visibleNow().map((t) => t.head);
  assert.deepEqual(visibleHeads.slice(-2), ['runtime-temp-0', 'runtime-temp-1']);
  // A bucket generated at the current processing step is not its own evidence (Eq. 9).
  assert.deepEqual(causalVisible([], [{ step: 2, triplets: [{ head: 'runtime-current', relation: 'supports', tail: 'x' }] }], 2), []);

  store.discardTemp();
  const roundEndText = await assembledContextText(ctx, assert);
  assert.ok(!roundEndText.includes('runtime-temp-0'), 'temp layer must be dropped at round end');
  assert.ok(!roundEndText.includes('runtime-temp-1'), 'temp layer must be dropped at round end');
  assert.ok(roundEndText.includes('runtime-base'), 'base layer survives the round');

  const curation = store.curate([
    { id: 'in-band', mappedOptions: ['A', 'A', 'B', 'B', 'C'], triplets: [{ head: 'runtime-persistent', relation: 'supports', tail: 'runtime-curated' }] },
    { id: 'too-easy', mappedOptions: ['A', 'A', 'A', 'A'], triplets: [{ head: 'runtime-rejected', relation: 'supports', tail: 'runtime-noise' }] },
    { id: 'no-valid', mappedOptions: [null, ''], triplets: [{ head: 'runtime-unmapped', relation: 'supports', tail: 'runtime-noise-2' }] },
  ]);
  assert.equal(curation.retained, 1);
  assert.equal(curation.added, 1);
  assert.equal(typeof curation.digest, 'string');
  assert.equal(curation.digest.length, 16);

  const curatedText = await assembledContextText(ctx, assert);
  assert.ok(curatedText.includes('runtime-persistent'), 'curated persistent triplet must be rendered');
  assert.ok(curatedText.includes('persistent curated knowledge'));
  assert.ok(!curatedText.includes('runtime-rejected'), 'out-of-band candidate must not be persisted');
  assert.ok(!curatedText.includes('runtime-unmapped'), 'unmapped candidate must not be persisted');
  const union = store.visibleNow().map((t) => t.head);
  assert.equal(union.filter((h) => h === 'runtime-base').length, 1);
  assert.equal(union.filter((h) => h === 'runtime-persistent').length, 1, 'Eq. (13): base ∪ persistent');

  assert.throws(() => store.curate([{ id: 'bad', mappedOptions: 'A', triplets: [] }]), TypeError);
  assert.throws(() => store.commitTemp('nope'), TypeError);
}