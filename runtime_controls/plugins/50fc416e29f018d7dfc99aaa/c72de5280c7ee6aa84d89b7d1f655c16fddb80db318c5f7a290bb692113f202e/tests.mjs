// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildInitialPrompt,
  buildFeedbackPrompt,
  canContinue,
  selectRetrieval,
  rankBySimilarity,
  summarizeRun,
  runRefinementLoop,
  apply,
  name,
  inject,
  __internals,
} from './index.mjs';

test('buildInitialPrompt embeds input and task', () => {
  const out = buildInitialPrompt({ input: 'CCO', taskPrompt: 'Make it more soluble.' });
  assert.equal(out, 'Make it more soluble. Input: CCO');
});

test('buildInitialPrompt rejects empty input', () => {
  assert.throws(() => buildInitialPrompt({ input: '   ', taskPrompt: 'x' }), TypeError);
  assert.throws(() => buildInitialPrompt({ input: 'CCO', taskPrompt: '' }), TypeError);
});

test('buildFeedbackPrompt carries both candidate and retrieved', () => {
  const out = buildFeedbackPrompt({ round: 1, candidate: 'CCN', retrieved: 'CCO', taskPrompt: 'more soluble' });
  assert.match(out, /round 1/);
  assert.match(out, /CCN/);
  assert.match(out, /CCO/);
  assert.match(out, /more soluble/);
});

test('buildFeedbackPrompt rejects bad round', () => {
  assert.throws(() => buildFeedbackPrompt({ round: 0, candidate: 'a', retrieved: 'b', taskPrompt: 'c' }), RangeError);
  assert.throws(() => buildFeedbackPrompt({ round: 1.5, candidate: 'a', retrieved: 'b', taskPrompt: 'c' }), RangeError);
});

test('canContinue respects budget', () => {
  assert.equal(canContinue({ round: 0, maxRounds: 2 }), true);
  assert.equal(canContinue({ round: 1, maxRounds: 2 }), true);
  assert.equal(canContinue({ round: 2, maxRounds: 2 }), false);
  assert.equal(canContinue({ round: 0, maxRounds: undefined }), true);
  assert.equal(canContinue({ round: 2, maxRounds: undefined }), false);
});

test('canContinue rejects invalid budget', () => {
  assert.throws(() => canContinue({ round: 0, maxRounds: 0 }), RangeError);
  assert.throws(() => canContinue({ round: 0, maxRounds: 99 }), RangeError);
  assert.throws(() => canContinue({ round: -1, maxRounds: 2 }), RangeError);
});

test('selectRetrieval picks highest similarity among D-true candidates', () => {
  const candidates = [
    { value: 'A', similarity: 0.4 },
    { value: 'B', similarity: 0.9 },
    { value: 'C', similarity: 0.7 },
  ];
  const feedback = (v) => v !== 'B';
  const best = selectRetrieval({ candidates, feedback });
  assert.deepEqual(best, { value: 'C', similarity: 0.7 });
});

test('selectRetrieval returns null when nothing passes D', () => {
  const best = selectRetrieval({ candidates: [{ value: 'A', similarity: 1 }], feedback: () => false });
  assert.equal(best, null);
});

test('selectRetrieval rejects non-array candidates', () => {
  assert.throws(() => selectRetrieval({ candidates: null, feedback: () => true }), TypeError);
  assert.throws(() => selectRetrieval({ candidates: [], feedback: 'nope' }), TypeError);
});

test('rankBySimilarity is stable on ties', () => {
  const ranked = rankBySimilarity([
    { value: 'A', similarity: 0.5 },
    { value: 'B', similarity: 0.9 },
    { value: 'C', similarity: 0.5 },
  ]);
  assert.deepEqual(ranked.map((r) => r.value), ['B', 'A', 'C']);
});

test('summarizeRun counts rounds and keeps history', () => {
  const summary = summarizeRun({
    rounds: [
      { round: 1, candidate: 'X', accepted: false },
      { round: 2, candidate: 'Y', accepted: true },
    ],
    exitReason: 'satisfied',
    finalCandidate: 'Y',
  });
  assert.equal(summary.rounds, 2);
  assert.equal(summary.exitReason, 'satisfied');
  assert.equal(summary.finalCandidate, 'Y');
  assert.equal(summary.history.length, 2);
});

test('summarizeRun rejects bad exitReason', () => {
  assert.throws(() => summarizeRun({ rounds: [], exitReason: '' }), TypeError);
});

test('runRefinementLoop exits on first satisfied candidate', async () => {
  const calls = [];
  const result = await runRefinementLoop({
    input: 'IN',
    taskPrompt: 'TASK',
    maxRounds: 3,
    generate: async ({ round }) => {
      calls.push(round);
      return 'GOOD';
    },
    feedback: async ({ candidate }) => candidate === 'GOOD',
    retrieve: async () => {
      throw new Error('retrieve should not be called');
    },
  });
  assert.equal(result.exitReason, 'satisfied');
  assert.equal(result.finalCandidate, 'GOOD');
  assert.equal(result.rounds, 1);
  assert.deepEqual(calls, [1]);
});

test('runRefinementLoop uses retrieval prompt on second round', async () => {
  const prompts = [];
  const result = await runRefinementLoop({
    input: 'IN',
    taskPrompt: 'TASK',
    maxRounds: 2,
    generate: async ({ round, prompt }) => {
      prompts.push(prompt);
      return round === 1 ? 'BAD' : 'GOOD';
    },
    feedback: async ({ candidate }) => candidate === 'GOOD',
    retrieve: async () => ({ value: 'REF' }),
  });
  assert.equal(result.exitReason, 'satisfied');
  assert.equal(result.rounds, 2);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /BAD/);
  assert.match(prompts[1], /REF/);
});

test('runRefinementLoop exhausts budget and returns last valid candidate', async () => {
  const result = await runRefinementLoop({
    input: 'IN',
    taskPrompt: 'TASK',
    maxRounds: 2,
    generate: async ({ round }) => `C${round}`,
    feedback: async () => false,
    retrieve: async () => ({ value: 'REF' }),
  });
  assert.equal(result.exitReason, 'exhausted');
  assert.equal(result.rounds, 2);
  assert.equal(result.finalCandidate, 'C2');
});

test('runRefinementLoop stops when retrieval is empty', async () => {
  const result = await runRefinementLoop({
    input: 'IN',
    taskPrompt: 'TASK',
    maxRounds: 3,
    generate: async () => 'BAD',
    feedback: async () => false,
    retrieve: async () => null,
  });
  assert.equal(result.exitReason, 'retrieval-empty');
  assert.equal(result.rounds, 1);
  assert.equal(result.finalCandidate, 'BAD');
});

test('runRefinementLoop rejects missing collaborators', async () => {
  await assert.rejects(
    runRefinementLoop({ input: 'IN', taskPrompt: 'TASK', generate: async () => 'x', feedback: async () => true }),
    TypeError,
  );
  await assert.rejects(
    runRefinementLoop({ input: '', taskPrompt: 'TASK', generate: async () => 'x', feedback: async () => true, retrieve: async () => null }),
    TypeError,
  );
});

test('runRefinementLoop honors abort signal', async () => {
  const controller = new AbortController();
  controller.abort();
  const result = await runRefinementLoop({
    input: 'IN',
    taskPrompt: 'TASK',
    maxRounds: 2,
    generate: async () => 'X',
    feedback: async () => false,
    retrieve: async () => ({ value: 'R' }),
    signal: controller.signal,
  });
  assert.equal(result.exitReason, 'aborted');
  assert.equal(result.rounds, 0);
});

test('plugin exports expected metadata', () => {
  assert.equal(name, 'chatdrug-refloop');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(__internals.SERVICE_NAME, 'chatdrug-refloop:orchestrator');
  assert.equal(__internals.SECTION_NAME, 'chatdrug-refloop:state');
});

test('apply registers service and prompt section on a fake ctx', async () => {
  const provided = new Map();
  const sections = [];
  const fakeCtx = {
    provide: (key, value) => provided.set(key, value),
    systemPrompt: {
      section: (spec) => sections.push(spec),
    },
  };
  const service = apply(fakeCtx, { maxRounds: 2 });
  assert.equal(provided.get('chatdrug-refloop:orchestrator'), service);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'chatdrug-refloop:state');
  assert.equal(typeof sections[0].text, 'function');
  assert.match(sections[0].text(), /No refinement loop/);

  const result = await service.run({
    input: 'IN',
    taskPrompt: 'TASK',
    generate: async () => 'OK',
    feedback: async () => true,
    retrieve: async () => ({ value: 'R' }),
  });
  assert.equal(result.exitReason, 'satisfied');
  assert.match(sections[0].text(), /satisfied/);
  assert.match(sections[0].text(), /OK/);
});

test('apply rejects invalid maxRounds config', () => {
  const fakeCtx = { provide: () => {}, systemPrompt: { section: () => {} } };
  assert.throws(() => apply(fakeCtx, { maxRounds: 0 }), RangeError);
  assert.throws(() => apply(fakeCtx, { maxRounds: 1.5 }), TypeError);
});

// Real DSH Profile check: uses the host ctx directly, no mock ctx, no model calls.
// The host probe calls this as runtimeCheck(ctx, assert, {}), so entryId/role are
// optional metadata and are only asserted when a caller supplies them.
export async function runtimeCheck(ctx, assert, options = {}) {
  if (options.role !== undefined) assert.equal(options.role, 'orchestration');
  if (options.entryId !== undefined) {
    assert.equal(typeof options.entryId, 'string');
    assert.ok(options.entryId.length > 0, 'entryId must not be empty');
  }

  const service = ctx.reflect?.get?.('chatdrug-refloop:orchestrator');
  assert.ok(service, 'orchestrator service must be registered on the host ctx');
  assert.equal(typeof service.run, 'function');
  assert.equal(typeof service.status, 'function');

  // Reject path: missing collaborators must throw, not silently succeed.
  await assert.rejects(service.run({ input: 'IN', taskPrompt: 'TASK' }), TypeError);

  // Real execution path through the host-provided service.
  const result = await service.run({
    input: 'CCO',
    taskPrompt: 'make more soluble',
    maxRounds: 2,
    generate: async ({ round }) => (round === 1 ? 'CCN' : 'CCO'),
    feedback: async ({ candidate }) => candidate === 'CCO',
    retrieve: async () => ({ value: 'CCO' }),
  });
  assert.equal(result.exitReason, 'satisfied');
  assert.equal(result.rounds, 2);
  assert.equal(result.finalCandidate, 'CCO');

  const status = service.status();
  assert.equal(status.lastExitReason, 'satisfied');
  assert.equal(status.lastRounds, 2);

  // Prompt section must reflect the observed state after assembly.
  if (ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function') {
    const assembled = await ctx.systemPrompt.assemble({});
    const sections = Array.isArray(assembled.sections) ? assembled.sections : [];
    const ours = sections.find((s) => s && s.name === 'chatdrug-refloop:state');
    assert.ok(ours, 'state section must be present in assembled prompt');
    assert.equal(typeof ours.text, 'string');
    assert.match(ours.text, /satisfied/);
  }
}
