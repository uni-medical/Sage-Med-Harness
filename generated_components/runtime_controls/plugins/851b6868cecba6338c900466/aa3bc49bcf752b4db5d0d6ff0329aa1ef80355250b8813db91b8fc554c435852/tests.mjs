// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { gateCandidate, submitToolName } from './index.mjs';

const SOURCE_TEXT = '我父亲曾说我很失败。面试后我有些担心，但我不认为自己一无是处。';
const CONTEXT_WINDOW = '来访者刚谈到面试，最近只是普通的工作压力。';

function makeCandidate(candidateId) {
  return {
    candidateId,
    nodes: [
      { id: 'n-work', kind: 'topic' },
      { id: 'n-self', kind: 'belief' }
    ],
    edges: [
      { id: 'e-supported', from: 'n-work', to: 'n-self', label: 'work-worry' },
      { id: 'e-unsupported', from: 'n-self', to: 'n-work', label: 'worthless' }
    ]
  };
}

function makeVerdicts() {
  return [
    { target: 'node', id: 'n-work', supported: true, basis: { source: 'utterance', quote: '面试后我有些担心' } },
    { target: 'node', id: 'n-self', supported: true, basis: { source: 'utterance', quote: '不认为自己一无是处' } },
    { target: 'edge', id: 'e-supported', supported: true, basis: { source: 'context', quote: '最近只是普通的工作压力' } },
    { target: 'edge', id: 'e-unsupported', supported: false, errorType: 'ignored_negation' }
  ];
}

test('positive', () => {
  const candidateId = 'cand-pos';
  const result = gateCandidate({
    candidateId,
    candidate: makeCandidate(candidateId),
    sourceText: SOURCE_TEXT,
    contextWindow: CONTEXT_WINDOW,
    verdicts: makeVerdicts(),
    gateEnabled: true
  });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.gateEnabled, true);
  assert.deepEqual(result.admitted.nodes.map(node => node.id), ['n-work', 'n-self']);
  assert.deepEqual(result.admitted.edges.map(edge => edge.id), ['e-supported']);
  assert.deepEqual(result.pruned.edges.map(edge => edge.id), ['e-unsupported']);
  assert.equal(result.pruned.nodes.length, 0);
  assert.equal(result.rollback.applied, true);
  assert.deepEqual(result.rollback.removedNodeIds, []);
  assert.deepEqual(result.rollback.removedEdgeIds, ['e-unsupported']);
  assert.equal(result.allSupported, false);
  assert.equal(result.keptBases.length, 3);
});

test('negative', () => {
  const candidateId = 'cand-neg';
  const result = gateCandidate({
    candidateId,
    candidate: makeCandidate(candidateId),
    sourceText: SOURCE_TEXT,
    contextWindow: CONTEXT_WINDOW,
    verdicts: makeVerdicts(),
    gateEnabled: false
  });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.gateEnabled, false);
  assert.deepEqual(result.admitted.nodes.map(node => node.id), ['n-work', 'n-self']);
  assert.deepEqual(result.admitted.edges.map(edge => edge.id), ['e-supported', 'e-unsupported']);
  assert.equal(result.pruned.nodes.length, 0);
  assert.equal(result.pruned.edges.length, 0);
  assert.equal(result.rollback.applied, false);
  assert.equal(result.allSupported, null);
});

test('all-supported-is-retained-without-rollback', () => {
  const candidateId = 'cand-all';
  const verdicts = makeVerdicts().map(verdict => {
    if (verdict.id !== 'e-unsupported') return verdict;
    return { target: 'edge', id: 'e-unsupported', supported: true, basis: { source: 'utterance', quote: '我父亲曾说我很失败' } };
  });
  const result = gateCandidate({
    candidateId,
    candidate: makeCandidate(candidateId),
    sourceText: SOURCE_TEXT,
    contextWindow: CONTEXT_WINDOW,
    verdicts,
    gateEnabled: true
  });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.allSupported, true);
  assert.equal(result.rollback.applied, false);
  assert.deepEqual(result.admitted.edges.map(edge => edge.id), ['e-supported', 'e-unsupported']);
  assert.equal(result.pruned.edges.length, 0);
});

test('missing-verdicts-is-rejected', () => {
  const candidateId = 'cand-missing';
  const result = gateCandidate({
    candidateId,
    candidate: makeCandidate(candidateId),
    sourceText: SOURCE_TEXT,
    contextWindow: CONTEXT_WINDOW
  });
  assert.equal(result.ok, false);
  assert.equal(result.rejected, true);
  assert.ok(result.reason.includes('verdicts'), result.reason);
  assert.equal(result.admitted, undefined);
});

test('incomplete-verdicts-is-rejected', () => {
  const candidateId = 'cand-incomplete';
  const verdicts = makeVerdicts().filter(item => item.id !== 'e-unsupported');
  const result = gateCandidate({
    candidateId,
    candidate: makeCandidate(candidateId),
    sourceText: SOURCE_TEXT,
    contextWindow: CONTEXT_WINDOW,
    verdicts
  });
  assert.equal(result.ok, false);
  assert.equal(result.rejected, true);
  assert.ok(result.reason.includes('missing verdict for edge:e-unsupported'), result.reason);
});

test('basis-must-be-locatable-in-source-or-context', () => {
  const candidateId = 'cand-basis';
  const verdicts = makeVerdicts().map(item => item.id === 'e-supported'
    ? { ...item, basis: { source: 'utterance', quote: '不存在于原文的片段' } }
    : item);
  const result = gateCandidate({
    candidateId,
    candidate: makeCandidate(candidateId),
    sourceText: SOURCE_TEXT,
    contextWindow: CONTEXT_WINDOW,
    verdicts
  });
  assert.equal(result.ok, false);
  assert.equal(result.rejected, true);
  assert.ok(result.reason.includes('basis.quote not found'), result.reason);
});

test('invalid-candidate-graph-is-rejected', () => {
  const candidateId = 'cand-bad-graph';
  const result = gateCandidate({
    candidateId,
    candidate: { candidateId, nodes: [{ id: 'n1' }, { id: 'n1' }], edges: [] },
    sourceText: SOURCE_TEXT,
    contextWindow: CONTEXT_WINDOW,
    verdicts: []
  });
  assert.equal(result.ok, false);
  assert.equal(result.rejected, true);
  assert.ok(result.reason.includes('candidate node id repeats: n1'), result.reason);
});

export async function runtimeCheck(ctx, assert) {
  const unique = globalThis.crypto.randomUUID();
  const candidateId = 'rc-' + unique;
  const nodeWork = 'nw-' + unique;
  const nodeSelf = 'ns-' + unique;
  const goodEdgeId = 'good-' + unique;
  const badEdgeId = 'bad-' + unique;
  const sourceText = '面试后我有些担心，但我不认为自己一无是处。';
  const contextWindow = '最近只是普通的工作压力。';
  const input = {
    candidateId,
    candidate: {
      candidateId,
      nodes: [
        { id: nodeWork, kind: 'topic' },
        { id: nodeSelf, kind: 'belief' }
      ],
      edges: [
        { id: goodEdgeId, from: nodeWork, to: nodeSelf, label: 'work-worry' },
        { id: badEdgeId, from: nodeSelf, to: nodeWork, label: 'worthless' }
      ]
    },
    sourceText,
    contextWindow,
    verdicts: [
      { target: 'node', id: nodeWork, supported: true, basis: { source: 'utterance', quote: '面试后我有些担心' } },
      { target: 'node', id: nodeSelf, supported: true, basis: { source: 'utterance', quote: '不认为自己一无是处' } },
      { target: 'edge', id: goodEdgeId, supported: true, basis: { source: 'context', quote: '最近只是普通的工作压力' } },
      { target: 'edge', id: badEdgeId, supported: false, errorType: 'ignored_negation' }
    ]
  };
  const before = await ctx.systemPrompt.assemble({});
  const beforeText = JSON.stringify(before ?? {});
  assert.ok(!beforeText.includes(candidateId), 'unique candidate should not be present before submission');
  const callId = 'call-' + unique;
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: submitToolName, arguments: JSON.stringify(input) }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find(item => item.callId === callId);
  assert.ok(hit, 'submit tool call result missing');
  const resultItem = hit.result;
  assert.equal(resultItem.isError, false, resultItem.error?.message);
  const value = resultItem.value;
  assert.equal(value.ok, true, value.reason);
  assert.deepEqual(value.admitted.edges.map(edge => edge.id), [goodEdgeId]);
  assert.deepEqual(value.pruned.edges.map(edge => edge.id), [badEdgeId]);
  assert.deepEqual(value.admitted.nodes.map(node => node.id), [nodeWork, nodeSelf]);
  assert.equal(value.rollback.applied, true);
  assert.deepEqual(value.rollback.removedEdgeIds, [badEdgeId]);
  const after = await ctx.systemPrompt.assemble({});
  const afterText = JSON.stringify(after ?? {});
  assert.ok(afterText.includes(candidateId), 'verified candidate state is not visible in systemPrompt');
  assert.ok(afterText.includes(goodEdgeId), 'admitted edge is not visible in systemPrompt');
  assert.ok(!afterText.includes(badEdgeId), 'pruned edge leaked into systemPrompt');
}