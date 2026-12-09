// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  normalizeGene,
  normalizeScore,
  makeObservation,
  summarizeObservations,
  selectObservationsWithinBudget,
  diversifyByBucket,
  excludeTested,
  createMemoryStore,
  apply,
} from './index.mjs';

test('name and inject are declared', () => {
  assert.equal(name, 'biodiscovery-round-context');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('normalizeGene accepts valid symbols and rejects junk', () => {
  assert.equal(normalizeGene(' mapk1 '), 'MAPK1');
  assert.equal(normalizeGene('HLA-DRB1'), 'HLA-DRB1');
  assert.equal(normalizeGene(''), null);
  assert.equal(normalizeGene('   '), null);
  assert.equal(normalizeGene('bad gene'), null);
  assert.equal(normalizeGene(42), null);
  assert.equal(normalizeGene(null), null);
});

test('normalizeScore handles numbers and numeric strings', () => {
  assert.equal(normalizeScore(0.5), 0.5);
  assert.equal(normalizeScore('-1.25'), -1.25);
  assert.equal(normalizeScore(''), null);
  assert.equal(normalizeScore('abc'), null);
  assert.equal(normalizeScore(NaN), null);
  assert.equal(normalizeScore(Infinity), null);
  assert.equal(normalizeScore(undefined), null);
});

test('makeObservation rejects invalid inputs', () => {
  assert.deepEqual(makeObservation('TP53', '0.1', 2), { gene: 'TP53', score: 0.1, round: 2 });
  assert.equal(makeObservation('', 0.1, 1), null);
  assert.equal(makeObservation('TP53', 'x', 1), null);
  assert.deepEqual(makeObservation('TP53', 0.1, -1), { gene: 'TP53', score: 0.1, round: 0 });
});

test('summarizeObservations computes deterministic stats', () => {
  const s = summarizeObservations([
    { gene: 'A', score: 1, round: 0 },
    { gene: 'B', score: -1, round: 0 },
    { gene: 'C', score: 3, round: 1 },
  ]);
  assert.equal(s.count, 3);
  assert.equal(s.hits, 2);
  assert.equal(s.mean, 1);
  assert.equal(s.min, -1);
  assert.equal(s.max, 3);
  assert.equal(s.rounds, 2);
  const empty = summarizeObservations([]);
  assert.equal(empty.count, 0);
  assert.equal(empty.mean, 0);
});

test('selectObservationsWithinBudget keeps newest and folds the rest', () => {
  const obs = [];
  for (let i = 0; i < 10; i += 1) {
    obs.push({ gene: `G${i}`, score: i, round: i });
  }
  const sel = selectObservationsWithinBudget(obs, 40, 3);
  assert.equal(sel.kept.length, 3);
  assert.equal(sel.folded.length, 7);
  const keptRounds = sel.kept.map((o) => o.round);
  assert.deepEqual(keptRounds, [7, 8, 9]);
  assert.ok(sel.usedChars <= 40);
});

test('selectObservationsWithinBudget handles empty and invalid budget', () => {
  const sel = selectObservationsWithinBudget([], 100, 5);
  assert.equal(sel.kept.length, 0);
  assert.equal(sel.folded.length, 0);
  const sel2 = selectObservationsWithinBudget([{ gene: 'A', score: 1, round: 0 }], -5, 0);
  assert.equal(sel2.kept.length, 1);
});

test('diversifyByBucket round-robins across buckets', () => {
  const bucketOf = (g) => (g.startsWith('A') ? 'a' : 'b');
  const out = diversifyByBucket(['A1', 'A2', 'B1', 'B2'], bucketOf, 4);
  assert.deepEqual(out, ['A1', 'B1', 'A2', 'B2']);
  const limited = diversifyByBucket(['A1', 'A2', 'B1'], bucketOf, 2);
  assert.deepEqual(limited, ['A1', 'B1']);
});

test('excludeTested removes tested genes and invalid entries', () => {
  const out = excludeTested(['TP53', 'mapk1', 'bad gene', 'EGFR'], ['TP53']);
  assert.deepEqual(out, ['MAPK1', 'EGFR']);
});

test('memory store builds context with task, observations, literature', () => {
  const store = createMemoryStore({ charBudget: 200, maxRecentObservations: 5 });
  store.setTask('Find genes regulating IFNG.');
  store.addObservations([{ gene: 'TP53', score: 0.5 }], 0);
  store.addObservations([{ gene: 'EGFR', score: -0.2 }], 1);
  store.addLiterature('STUB1 destabilizes IFNG-R1.');
  const text = store.buildContextText();
  assert.ok(text.includes('Find genes regulating IFNG.'));
  assert.ok(text.includes('TP53: 0.500000'));
  assert.ok(text.includes('EGFR: -0.200000'));
  assert.ok(text.includes('STUB1 destabilizes IFNG-R1.'));
  assert.ok(!text.includes('Candidate genes'));
});

test('invalid streak triggers candidate injection with diversity', () => {
  const store = createMemoryStore({ invalidStreakThreshold: 2 });
  store.setTask('task');
  store.setCandidatePool(['A1', 'A2', 'B1', 'B2'], (g) => (g.startsWith('A') ? 'a' : 'b'));
  store.addObservations([{ gene: 'A2', score: 0.1 }], 0);
  // A fresh, untested selection is valid and leaves the streak at zero.
  store.recordSelection(['A1'], ['A1', 'A2', 'B1', 'B2']);
  assert.equal(store.shouldInjectCandidates(), false);
  // Re-selecting an already observed gene is a duplicate/invalid selection.
  store.recordSelection(['A2'], ['A1', 'A2', 'B1', 'B2']);
  assert.equal(store.shouldInjectCandidates(), false);
  store.recordSelection(['A2'], ['A1', 'A2', 'B1', 'B2']);
  assert.equal(store.shouldInjectCandidates(), true);
  const text = store.buildContextText();
  assert.ok(text.includes('Candidate genes'));
  assert.ok(text.includes('A1'));
  assert.ok(text.includes('B1'));
  const candidateLine = text
    .split('\n')
    .find((line) => line.includes('A1') && line.includes('B1'));
  assert.ok(candidateLine, 'candidate summary line present');
  assert.ok(!candidateLine.includes('A2'), 'already tested genes are excluded from candidates');
  assert.ok(
    candidateLine.indexOf('A1') < candidateLine.indexOf('B1'),
    'dual-bucket candidates round-robin across buckets'
  );
});

test('recordSelection resets streak on valid selection', () => {
  const store = createMemoryStore({ invalidStreakThreshold: 2 });
  store.recordSelection(['bad gene'], ['A1']);
  assert.equal(store.state.invalidStreak, 1);
  store.recordSelection(['A1'], ['A1']);
  assert.equal(store.state.invalidStreak, 0);
});

test('apply registers a dynamic context and provides service', () => {
  const contexts = [];
  const provided = {};
  const fakeCtx = {
    systemPrompt: {
      context: (spec) => contexts.push(spec),
    },
    provide: (key, svc) => {
      provided[key] = svc;
    },
  };
  const svc = apply(fakeCtx, { charBudget: 100 });
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, 'biodiscovery-round-context:memory');
  assert.equal(typeof contexts[0].text, 'function');
  svc.setTask('hello');
  const text = contexts[0].text();
  assert.ok(text.includes('hello'));
  assert.ok(provided['biodiscovery-round-context:memory']);
});

test('apply throws when systemPrompt.context missing', () => {
  assert.throws(() => apply({}, {}), /systemPrompt\.context is required/);
});

// ---------- runtimeCheck ----------

const CONTEXT_NAME = 'biodiscovery-round-context:memory';
const SERVICE_NAME = 'biodiscovery-round-context:memory';

// Resolve the service the installed Entry registered on the real host context.
function installedService(ctx) {
  for (const name of [SERVICE_NAME, 'biodiscovery-round-context']) {
    let value;
    try {
      value = ctx.reflect.get(name);
    } catch {
      value = undefined;
    }
    if (
      value &&
      typeof value === 'object' &&
      typeof value.setTask === 'function' &&
      typeof value.addObservations === 'function' &&
      typeof value.addLiterature === 'function' &&
      typeof value.setCandidatePool === 'function' &&
      typeof value.recordSelection === 'function'
    ) {
      return value;
    }
  }
  return null;
}

export async function runtimeCheck(ctx, assert, helpers = {}) {
  const { entryId, role } = helpers || {};
  // The native profile self-check passes no role; the acceptance contract passes one.
  assert.ok(
    role === undefined || role === 'contextMemory',
    `this Entry must run with the contextMemory role, got ${role}`
  );
  assert.ok(ctx && ctx.systemPrompt, 'the real host context must expose systemPrompt');
  assert.equal(typeof ctx.systemPrompt.assemble, 'function', 'the real systemPrompt assembly must be available');

  const read = async () => {
    const assembly = await ctx.systemPrompt.assemble({});
    const contexts = Array.isArray(assembly?.contexts) ? assembly.contexts : [];
    const own = contexts.filter(
      (context) => context && typeof context.name === 'string' && /biodiscovery/i.test(context.name)
    );
    const mine = own.filter((context) => context.name === CONTEXT_NAME && typeof context.text === 'string');
    return { names: own.map((context) => context.name), text: mine.map((context) => context.text).join('\n') };
  };

  const svc = installedService(ctx);
  assert.ok(svc, 'the installed Entry must expose its memory service through ctx.reflect');
  assert.equal(typeof svc.snapshot, 'function', 'the service must expose a state snapshot');

  // Drive the real registered service; the assembled context must follow it.
  svc.setTask('RUNTIME_TASK_MARKER: identify genes regulating IFNG.');
  svc.addObservations([{ gene: 'STAT1', score: 1.25, round: 0 }], 0);
  svc.addObservations([{ gene: 'JAK2', score: -0.5, round: 1 }], 1);
  svc.addLiterature('RUNTIME_LIT_MARKER: STUB1 destabilizes IFNG-R1.');

  const first = await read();
  assert.ok(first.names.some((name) => /biodiscovery/i.test(name)), 'a uniquely named biodiscovery context is registered');
  assert.ok(first.text.includes('RUNTIME_TASK_MARKER'), 'task description is assembled into the context');
  assert.ok(first.text.includes('STAT1: 1.250000'), 'positive observation is assembled into the context');
  assert.ok(first.text.includes('JAK2: -0.500000'), 'negative observation is assembled into the context');
  assert.ok(first.text.includes('RUNTIME_LIT_MARKER'), 'literature summary is assembled into the context');

  // The context callback reads live state on every assembly.
  svc.addObservations([{ gene: 'MAPK1', score: 0.77, round: 2 }], 2);
  const second = await read();
  assert.ok(second.text.includes('MAPK1: 0.770000'), 'new observations appear in the next assembly');
  assert.ok(second.text.includes('STAT1'), 'older observations are still retained');

  // Deterministic: unchanged state must assemble byte-identical text.
  const again = await read();
  assert.equal(again.text, second.text, 'the assembled context is deterministic for unchanged state');

  // Invalid-streak path: repeated duplicate selections trigger the candidate summary.
  svc.setCandidatePool(
    ['CANDX1', 'CANDX2', 'CANDX3', 'CANDY1', 'CANDY3'],
    (gene) => (gene.startsWith('CANDX') ? 'x' : 'y')
  );
  svc.addObservations([{ gene: 'CANDX2', score: 0.9, round: 3 }], 3);
  const beforeStreak = await read();
  assert.ok(!beforeStreak.text.includes('Candidate genes'), 'candidates are hidden before the invalid threshold');

  for (let attempt = 0; attempt < 3 && !svc.shouldInjectCandidates(); attempt += 1) {
    svc.recordSelection(['CANDX2']);
  }
  assert.equal(svc.shouldInjectCandidates(), true, 'duplicate selections build the invalid streak');
  const injected = await read();
  assert.ok(injected.text.includes('Candidate genes'), 'candidate summary is injected after the threshold');
  assert.ok(injected.text.includes('CANDX1'), 'untested candidates are listed');
  assert.ok(injected.text.includes('CANDY1'), 'candidates round-robin across pathway buckets');
  const candidateLine = injected.text.split('\n').find((line) => line.includes('CANDX1') && line.includes('CANDY1'));
  assert.ok(candidateLine, 'candidate diversity line present');
  assert.ok(!candidateLine.includes('CANDX2'), 'already tested candidates are excluded');

  svc.recordSelection(['CANDX1'], ['CANDX1']);
  const afterValid = await read();
  assert.ok(!afterValid.text.includes('Candidate genes'), 'a valid selection resets the invalid streak');

  // Rejected input must not corrupt the assembled context.
  svc.addObservations(
    [
      { gene: 'BAD GENE', score: 1 },
      { gene: 'BADSCORE', score: 'not-a-number' },
      { gene: 'GOODGENE', score: '2.5' },
    ],
    4
  );
  const afterRejection = await read();
  assert.ok(!afterRejection.text.includes('BAD GENE'), 'invalid gene identifiers are rejected');
  assert.ok(!afterRejection.text.includes('BADSCORE'), 'non-finite scores are rejected');
  assert.ok(afterRejection.text.includes('GOODGENE'), 'finite stringified scores are accepted');
  assert.ok(afterRejection.text.includes('2.5'), 'accepted stringified scores keep their value');

  const rejectedAgain = await read();
  assert.equal(rejectedAgain.text, afterRejection.text, 'rejected input leaves the context unchanged');

  return { ok: true, entryId: entryId || null };
}
