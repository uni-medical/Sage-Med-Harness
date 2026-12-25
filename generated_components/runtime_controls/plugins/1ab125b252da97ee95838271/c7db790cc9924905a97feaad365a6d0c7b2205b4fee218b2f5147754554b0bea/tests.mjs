// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { createEvaluationState, applyEvaluation, buildPromptText } from './index.mjs';

const TOOL_NAME = 'evaluationFeedbackSelect';
const baseInput = {
  clientId: 'client-1',
  modality: 'general',
  version: 'adapter-v1',
  candidateGroupId: 'group-1'
};

test('positive', () => {
  const initial = createEvaluationState();
  const input = {
    ...baseInput,
    candidates: [
      { index: 0, text: 'candidate-A', pointScore: 10 },
      { index: 1, text: 'candidate-B', pointScore: 8 }
    ],
    pairwise: [
      { i: 0, j: 1, forward: 1, reverse: 1 }
    ]
  };
  const applied = applyEvaluation(initial, 'session-pos', input);
  assert.equal(applied.result.selected.text, 'candidate-B');
  assert.equal(applied.result.selected.index, 1);
  assert.equal(applied.result.selected.depth, 1);
  assert.equal(applied.state.bpop.length, 1);
  assert.equal(applied.state.bpop[0].clientId, 'client-1');
  assert.equal(applied.state.bpop[0].modality, 'general');
  assert.equal(applied.state.bpop[0].version, 'adapter-v1');
  assert.equal(applied.state.bpop[0].candidateGroupId, 'group-1');
  assert.equal(applied.state.bpop[0].graph.edges.length, 1);
  const prompt = buildPromptText(applied.state, 'session-pos');
  assert.ok(prompt.includes('candidate-B'));
  assert.ok(!prompt.includes('candidate-A'));
});

test('negative', () => {
  const initial = createEvaluationState();
  assert.equal(initial.bpop.length, 0);
  assert.equal(buildPromptText(initial, 'session-neg'), '');

  const input = {
    ...baseInput,
    candidates: [
      { index: 0, text: 'candidate-A', pointScore: 10 },
      { index: 1, text: 'candidate-B', pointScore: 8 }
    ],
    pairwise: [
      { i: 0, j: 1, forward: 0, reverse: 0 }
    ]
  };
  const applied = applyEvaluation(initial, 'session-neg', input);
  assert.equal(applied.result.selected.text, 'candidate-A');
  assert.equal(applied.result.selected.index, 0);
  assert.equal(applied.result.selected.depth, 1);
  const prompt = buildPromptText(applied.state, 'session-neg');
  assert.ok(prompt.includes('candidate-A'));
  assert.ok(!prompt.includes('candidate-B'));
});

test('tie-breaks-by-point-then-index', () => {
  const initial = createEvaluationState();
  const input = {
    ...baseInput,
    candidates: [
      { index: 2, text: 'low', pointScore: 5 },
      { index: 0, text: 'high-first', pointScore: 9 },
      { index: 1, text: 'high-second', pointScore: 9 }
    ],
    pairwise: []
  };
  const applied = applyEvaluation(initial, 'session-tie', input);
  assert.equal(applied.result.selected.text, 'high-first');
  assert.equal(applied.result.selected.index, 0);
  assert.equal(applied.result.graph.edges.length, 0);
});

test('inconsistent-pairwise-creates-no-edge', () => {
  const initial = createEvaluationState();
  const input = {
    ...baseInput,
    candidates: [
      { index: 0, text: 'candidate-A', pointScore: 10 },
      { index: 1, text: 'candidate-B', pointScore: 8 }
    ],
    pairwise: [
      { i: 0, j: 1, forward: 0, reverse: 1 }
    ]
  };
  const applied = applyEvaluation(initial, 'session-conflict', input);
  assert.equal(applied.result.graph.edges.length, 0);
  assert.equal(applied.result.selected.text, 'candidate-A');
});

test('cycle-is-removed-by-weaker-edge', () => {
  const initial = createEvaluationState();
  const input = {
    ...baseInput,
    candidates: [
      { index: 0, text: 'A', pointScore: 5 },
      { index: 1, text: 'B', pointScore: 5 },
      { index: 2, text: 'C', pointScore: 5 }
    ],
    pairwise: [
      { i: 0, j: 1, forward: 0, reverse: 0, strength: 10 },
      { i: 1, j: 2, forward: 1, reverse: 1, strength: 5 },
      { i: 2, j: 0, forward: 2, reverse: 2, strength: 1 }
    ]
  };
  const applied = applyEvaluation(initial, 'session-cycle', input);
  assert.equal(applied.result.graph.edges.length, 2);
  assert.equal(applied.result.selected.text, 'A');
});

test('invalid-inputs-throw', () => {
  const initial = createEvaluationState();
  assert.throws(() => {
    applyEvaluation(initial, 'session-err', { ...baseInput, candidates: [] });
  });
  assert.throws(() => {
    applyEvaluation(initial, 'session-err', {
      ...baseInput,
      candidates: [
        { index: 0, text: 'A', pointScore: 1 },
        { index: 0, text: 'B', pointScore: 2 }
      ],
      pairwise: []
    });
  });
  assert.throws(() => {
    applyEvaluation(initial, 'session-err', {
      ...baseInput,
      candidates: [{ index: 0, text: 'A', pointScore: 1 }],
      pairwise: [{ i: 0, j: 1, forward: 0, reverse: 0 }]
    });
  });
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'systemPrompt.assemble is available');
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tool definitions is an array');
  assert.ok(defs.some((d) => d.name === TOOL_NAME), 'evaluationFeedback tool is registered');

  function textOf(value) {
    if (typeof value === 'string') return value;
    try { return JSON.stringify(value); } catch (_err) { return String(value); }
  }

  const unique = globalThis.crypto.randomUUID();
  const tokenA = `ef-${unique}-A`;
  const tokenB = `ef-${unique}-B`;
  const before = textOf(await ctx.systemPrompt.assemble({}));
  assert.ok(!before.includes(tokenB), 'selected token is not present before the feedback runs');

  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: TOOL_NAME,
      arguments: JSON.stringify({
        clientId: `client-${unique}`,
        modality: 'general',
        version: 'adapter-v-test',
        candidateGroupId: `group-${unique}`,
        candidates: [
          { index: 0, text: tokenA, pointScore: 10 },
          { index: 1, text: tokenB, pointScore: 8 }
        ],
        pairwise: [
          { i: 0, j: 1, forward: 1, reverse: 1 }
        ]
      })
    }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find((r) => r.callId === callId);
  assert.ok(hit, 'tool result is present');
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.selected.text, tokenB);
  assert.equal(item.value.selected.index, 1);
  assert.equal(item.value.selected.depth, 1);
  assert.equal(item.value.graph.edges.length, 1);
  assert.equal(item.value.bpopEntry.clientId, `client-${unique}`);
  assert.equal(item.value.bpopEntry.candidateGroupId, `group-${unique}`);

  const after = textOf(await ctx.systemPrompt.assemble({}));
  assert.ok(after.includes(tokenB), 'evaluation result changes the subsequent prompt');
  assert.ok(!after.includes(tokenA), 'unselected candidate is not injected into the prompt');
}
