// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  name,
  inject,
  apply,
  describeState,
  normalizeConclusion,
  conclusionOf,
  hasConsensus,
  majorityVote,
  rankCandidates,
  mergeDocuments,
  runRefinementLoop,
} from './index.mjs';

const SECTION = 'marag-orchestrator/state';
const INITIAL_SECTION_TEXT =
  'marag-orchestrator: rounds=0 stopReason=running documents=0 history=0';

test('exports the orchestration plugin identity', () => {
  assert.equal(name, 'marag-orchestrator');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('normalizeConclusion is deterministic', () => {
  assert.equal(normalizeConclusion('  Arch  6 '), 'arch 6');
  assert.equal(normalizeConclusion('ALPHA'), 'alpha');
  assert.throws(() => normalizeConclusion(7), TypeError);
});

test('conclusionOf accepts strings and conclusion objects', () => {
  assert.equal(conclusionOf(' Arch 6 '), 'arch 6');
  assert.equal(conclusionOf({ conclusion: 'Arch 6', score: 2 }), 'arch 6');
  assert.throws(() => conclusionOf(null), TypeError);
  assert.throws(() => conclusionOf({ answer: 'x' }), TypeError);
});

test('hasConsensus requires a non-empty agreeing candidate list', () => {
  assert.equal(hasConsensus(['Arch 6', ' arch  6 ']), true);
  assert.equal(hasConsensus([{ conclusion: 'A' }, ' a ']), true);
  assert.equal(hasConsensus(['A', 'B']), false);
  assert.equal(hasConsensus([]), false);
  assert.throws(() => hasConsensus('A'), TypeError);
});

test('majorityVote breaks ties by first appearance', () => {
  assert.deepEqual(majorityVote(['B', 'A', 'B']), {
    conclusion: 'b',
    counts: { b: 2, a: 1 },
    total: 3,
  });
  assert.deepEqual(majorityVote(['A', 'B']), {
    conclusion: 'a',
    counts: { a: 1, b: 1 },
    total: 2,
  });
  assert.throws(() => majorityVote([]), TypeError);
});

test('rankCandidates orders by score descending and stays stable', async () => {
  const ranked = await rankCandidates(['A', 'B', 'C'], async (candidate) => {
    if (candidate === 'A') return 1;
    return 3;
  });
  assert.deepEqual(
    ranked.map((entry) => entry.candidate),
    ['B', 'C', 'A'],
  );
  assert.deepEqual(
    ranked.map((entry) => entry.score),
    [3, 3, 1],
  );
  await assert.rejects(() => rankCandidates(['A'], async () => Number.NaN), TypeError);
});

test('mergeDocuments dedupes across lists while preserving order', () => {
  const merged = mergeDocuments(
    [
      [{ id: 'a' }, { id: 'b' }],
      [{ id: 'b' }, { id: 'c' }],
    ],
    (doc) => doc.id,
  );
  assert.deepEqual(merged.map((doc) => doc.id), ['a', 'b', 'c']);
});

test('runRefinementLoop stops early on normalized consensus', async () => {
  const solverInputs = [];
  const result = await runRefinementLoop({
    instruction: 'q',
    query: 'sub',
    maxRounds: 4,
    candidateCount: 2,
    queryCount: 2,
    solver: async (input) => {
      solverInputs.push(input);
      return ['Alpha', ' alpha '];
    },
    conflictQueries: async () => {
      throw new Error('conflict queries must not run once candidates agree');
    },
    retriever: async () => {
      throw new Error('retrieval must not run once candidates agree');
    },
    scorer: async () => 1,
  });
  assert.equal(result.stopReason, 'consensus');
  assert.equal(result.rounds, 1);
  assert.equal(result.answer, 'alpha');
  assert.deepEqual(result.documents, []);
  assert.equal(solverInputs.length, 1);
});

test('runRefinementLoop caps conflict queries and feeds ranked history forward', async () => {
  const retrievalCalls = [];
  const solverInputs = [];
  const result = await runRefinementLoop({
    instruction: 'q',
    query: 'sub',
    maxRounds: 4,
    candidateCount: 2,
    queryCount: 2,
    solver: async (input) => {
      solverInputs.push(input);
      return input.round === 1 ? ['A', 'B'] : ['B', 'B'];
    },
    conflictQueries: async () => ['query 1', 'query 2', 'query 3'],
    retriever: async (retrievalQuery) => {
      retrievalCalls.push(retrievalQuery);
      return [{ id: retrievalQuery }];
    },
    scorer: async (candidate) => (candidate === 'B' ? 2 : 1),
    documentKey: (doc) => doc.id,
  });
  assert.equal(result.stopReason, 'consensus');
  assert.equal(result.rounds, 2);
  assert.equal(result.answer, 'b');
  assert.deepEqual(retrievalCalls, ['query 1', 'query 2']);
  assert.deepEqual(
    result.documents.map((doc) => doc.id),
    ['query 1', 'query 2'],
  );
  assert.deepEqual(
    result.history.map((entry) => [entry.candidate, entry.score]),
    [
      ['B', 2],
      ['A', 1],
    ],
  );
  assert.equal(solverInputs[1].round, 2);
  assert.equal(solverInputs[1].documents.length, 2);
  assert.equal(solverInputs[1].history.length, 2);
});

test('runRefinementLoop votes after max rounds with stable duplicate scores', async () => {
  const result = await runRefinementLoop({
    instruction: 'q',
    query: 'sub',
    maxRounds: 1,
    candidateCount: 3,
    queryCount: 1,
    solver: async () => ['B', 'A', 'B'],
    conflictQueries: async () => ['q1'],
    retriever: async () => [{ id: 'x' }],
    scorer: async (candidate) => (candidate === 'A' ? 1 : 3),
    documentKey: (doc) => doc.id,
  });
  assert.equal(result.stopReason, 'max-rounds');
  assert.equal(result.rounds, 1);
  assert.equal(result.answer, 'b');
  assert.deepEqual(result.vote, {
    conclusion: 'b',
    counts: { b: 2, a: 1 },
    total: 3,
  });
  assert.deepEqual(
    result.history.map((entry) => [entry.candidate, entry.score]),
    [
      ['B', 3],
      ['B', 3],
      ['A', 1],
    ],
  );
});

test('runRefinementLoop rejects invalid options and empty candidates', async () => {
  const base = {
    instruction: 'q',
    query: 'sub',
    maxRounds: 2,
    candidateCount: 2,
    queryCount: 1,
    solver: async () => ['A'],
    conflictQueries: async () => [],
    retriever: async () => [],
    scorer: async () => 1,
  };
  await assert.rejects(() => runRefinementLoop({ ...base, instruction: '  ' }), TypeError);
  await assert.rejects(() => runRefinementLoop({ ...base, maxRounds: 0 }), TypeError);
  await assert.rejects(() => runRefinementLoop({ ...base, queryCount: 1.5 }), TypeError);
  await assert.rejects(
    () => runRefinementLoop({ ...base, solver: async () => [] }),
    TypeError,
  );
  await assert.rejects(() => runRefinementLoop({ ...base, scorer: 'no' }), TypeError);
});

test('describeState summarizes idle and active states', () => {
  assert.match(describeState(null), /idle/);
  assert.equal(
    describeState({
      rounds: 2,
      stopReason: 'consensus',
      documents: [{}, {}, {}],
      history: [{}, {}],
      answer: 'arch 6',
    }),
    'marag-orchestrator: rounds=2 stopReason=consensus documents=3 history=2 answer=arch 6',
  );
});

test('apply provides the service and registers the prompt section through effect', async () => {
  const provided = {};
  const sections = [];
  const disposers = [];
  let effectCalls = 0;
  const ctx = {
    provide(key, value) {
      provided[key] = value;
      return () => {
        delete provided[key];
      };
    },
    effect(fn) {
      effectCalls += 1;
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
    systemPrompt: {
      section(spec) {
        sections.push(spec);
        return () => {
          sections.length = 0;
        };
      },
    },
  };

  const service = apply(ctx, { maxRounds: 2, candidateCount: 2, queryCount: 1 });
  assert.equal(effectCalls, 1);
  assert.equal(provided.maragOrchestrator, service);
  assert.deepEqual(service.defaults, { maxRounds: 2, candidateCount: 2, queryCount: 1 });
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, SECTION);
  assert.equal(sections[0].order, 640);
  assert.equal(sections[0].text(), INITIAL_SECTION_TEXT);

  const result = await service.run({
    instruction: 'q',
    query: 'sub',
    solver: async () => ['A', 'B'],
    conflictQueries: async () => ['q1'],
    retriever: async () => [{ id: 'd1' }],
    scorer: async (candidate) => (candidate === 'A' ? 2 : 1),
    documentKey: (doc) => doc.id,
  });
  assert.equal(result.stopReason, 'max-rounds');
  assert.equal(result.answer, 'a');
  assert.equal(service.getState().rounds, 2);
  assert.equal(service.getState().documents.length, 1);
  assert.equal(service.getState().history.length, 2);
  assert.equal(
    sections[0].text(),
    'marag-orchestrator: rounds=2 stopReason=max-rounds documents=1 history=2 answer=a',
  );
  assert.equal(disposers.length, 1);
});

/**
 * Real-host contract check. Runs inside a live DSH Profile with the plugin
 * already loaded, so it must consume the provided service instead of applying
 * the plugin a second time.
 */
export async function runtimeCheck(ctx, check) {
  check.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires the real host context');
  check.equal(typeof ctx.systemPrompt?.assemble, 'function', 'systemPrompt service must be loaded');

  const orchestrator = ctx.maragOrchestrator;
  check.ok(orchestrator, 'plugin must provide maragOrchestrator on the real host');
  check.equal(typeof orchestrator.run, 'function', 'maragOrchestrator.run must be callable');
  check.equal(typeof orchestrator.getState, 'function', 'maragOrchestrator.getState must be callable');
  check.equal(typeof ctx.agents?.create, 'function', 'native AgentFactory must stay available');
  check.equal(typeof ctx.agents?.resume, 'function', 'native agent resume must stay available');

  for (const key of ['maxRounds', 'candidateCount', 'queryCount']) {
    const value = orchestrator.defaults?.[key];
    check.equal(Number.isInteger(value) && value > 0, true, `defaults.${key} must be a positive integer`);
  }

  const sectionOf = async () => {
    const assembled = await ctx.systemPrompt.assemble({});
    const matches = assembled.sections.filter((section) => section.name === SECTION);
    check.equal(matches.length, 1, 'exactly one marag-orchestrator/state section must be assembled');
    return matches[0].text;
  };

  check.equal(await sectionOf(), INITIAL_SECTION_TEXT);

  const retrievalCalls = [];
  const solverInputs = [];
  const run1 = await orchestrator.run({
    instruction: 'q',
    query: 'sub',
    maxRounds: 4,
    candidateCount: 2,
    queryCount: 2,
    solver: async (input) => {
      solverInputs.push(input);
      return input.round === 1 ? ['arch 4', 'arch 6'] : ['arch 6', 'arch 6'];
    },
    conflictQueries: async () => ['rln query 1', 'rln query 2', 'rln query 3'],
    retriever: async (retrievalQuery) => {
      retrievalCalls.push(retrievalQuery);
      return [{ id: retrievalQuery }];
    },
    scorer: async (candidate) => (candidate === 'arch 6' ? 2 : 1),
    documentKey: (doc) => doc.id,
  });
  check.equal(run1.stopReason, 'consensus');
  check.equal(run1.rounds, 2);
  check.equal(run1.answer, 'arch 6');
  check.deepEqual(retrievalCalls, ['rln query 1', 'rln query 2']);
  check.deepEqual(
    run1.documents.map((doc) => doc.id),
    ['rln query 1', 'rln query 2'],
  );
  check.deepEqual(
    run1.history.map((entry) => [entry.candidate, entry.score]),
    [
      ['arch 6', 2],
      ['arch 4', 1],
    ],
  );
  check.equal(solverInputs.length, 2);
  check.equal(solverInputs[1].round, 2);
  check.equal(solverInputs[1].documents.length, 2);
  check.equal(solverInputs[1].history.length, 2);
  check.equal(
    await sectionOf(),
    'marag-orchestrator: rounds=2 stopReason=consensus documents=2 history=2 answer=arch 6',
  );

  const run2 = await orchestrator.run({
    instruction: 'q',
    query: 'sub',
    maxRounds: 1,
    candidateCount: 3,
    queryCount: 1,
    solver: async () => ['B', 'A', 'B'],
    conflictQueries: async () => ['q1'],
    retriever: async () => [{ id: 'doc-x' }],
    scorer: async (candidate) => (candidate === 'A' ? 1 : 3),
    documentKey: (doc) => doc.id,
  });
  check.equal(run2.stopReason, 'max-rounds');
  check.equal(run2.answer, 'b');
  check.deepEqual(run2.vote, { conclusion: 'b', counts: { b: 2, a: 1 }, total: 3 });
  check.deepEqual(
    run2.history.map((entry) => [entry.candidate, entry.score]),
    [
      ['B', 3],
      ['B', 3],
      ['A', 1],
    ],
  );
  check.equal(
    await sectionOf(),
    'marag-orchestrator: rounds=1 stopReason=max-rounds documents=1 history=3 answer=b',
  );

  const run3 = await orchestrator.run({
    instruction: 'q',
    query: 'sub',
    maxRounds: 3,
    candidateCount: 2,
    queryCount: 2,
    solver: async () => ['Alpha', ' alpha '],
    conflictQueries: async () => {
      throw new Error('consensus must stop before conflict queries');
    },
    retriever: async () => {
      throw new Error('consensus must stop before retrieval');
    },
    scorer: async () => 1,
  });
  check.equal(run3.stopReason, 'consensus');
  check.equal(run3.answer, 'alpha');
  check.deepEqual(run3.documents, []);
  check.equal(
    await sectionOf(),
    'marag-orchestrator: rounds=1 stopReason=consensus documents=0 history=0 answer=alpha',
  );

  let rejected = 0;
  for (const overrides of [{ instruction: '   ' }, { maxRounds: 0 }, { candidateCount: 0 }]) {
    try {
      await orchestrator.run({
        instruction: 'q',
        query: 'sub',
        solver: async () => ['A'],
        conflictQueries: async () => [],
        retriever: async () => [],
        scorer: async () => 1,
        ...overrides,
      });
    } catch (error) {
      check.ok(error instanceof TypeError, 'invalid run options must reject with TypeError');
      rejected += 1;
    }
  }
  check.equal(rejected, 3, 'invalid run options must be rejected');

  try {
    await orchestrator.run({
      instruction: 'q',
      query: 'sub',
      solver: async () => [],
      conflictQueries: async () => [],
      retriever: async () => [],
      scorer: async () => 1,
    });
    check.ok(false, 'empty candidate list must be rejected');
  } catch (error) {
    check.ok(error instanceof TypeError, 'empty candidate list must reject with TypeError');
  }

  check.equal(
    orchestrator.getState().answer,
    null,
    'rejected runs must not publish a stale answer',
  );
}