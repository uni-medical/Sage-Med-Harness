// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { expandCitationCandidates } from './index.mjs';

function mapById(candidates) {
  const map = {};
  for (const candidate of candidates) map[candidate.paperId] = candidate;
  return map;
}

test('positive', () => {
  const result = expandCitationCandidates({
    active: true,
    relevantChunks: [{ chunkId: 'c1', paperId: 'seed-1' }],
    citationEdges: [
      { from: 'citer-1', to: 'seed-1', fromDoi: 'doi-citer-1' },
      { from: 'seed-1', to: 'citee-1', toDoi: 'doi-citee-1' }
    ],
    candidates: [{ paperId: 'existing-1' }]
  });
  assert.equal(result.didExpand, true);
  assert.equal(result.addedCount, 2);
  assert.equal(result.candidates.length, 3);
  const byId = mapById(result.candidates);
  assert.equal(byId['existing-1'].citer, false);
  assert.equal(byId['citer-1'].citer, true);
  assert.equal(byId['citer-1'].citee, false);
  assert.equal(byId['citer-1'].doi, 'doi-citer-1');
  assert.equal(byId['citee-1'].citee, true);
  assert.equal(byId['citee-1'].citer, false);
  assert.equal(byId['citee-1'].doi, 'doi-citee-1');
});

test('negative', () => {
  const result = expandCitationCandidates({
    active: false,
    relevantChunks: [{ chunkId: 'c1', paperId: 'seed-1' }],
    citationEdges: [
      { from: 'citer-1', to: 'seed-1', fromDoi: 'doi-citer-1' },
      { from: 'seed-1', to: 'citee-1', toDoi: 'doi-citee-1' }
    ],
    candidates: [{ paperId: 'existing-1' }]
  });
  assert.equal(result.didExpand, false);
  assert.equal(result.addedCount, 0);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].paperId, 'existing-1');
  assert.equal(result.candidates[0].citer, false);
  assert.equal(result.candidates[0].citee, false);
});

test('requires a relevant chunk seed', () => {
  const result = expandCitationCandidates({
    active: true,
    relevantChunks: [],
    citationEdges: [{ from: 'seed-1', to: 'citee-1' }],
    candidates: [{ paperId: 'existing-1' }]
  });
  assert.equal(result.didExpand, false);
  assert.equal(result.addedCount, 0);
  assert.equal(result.candidates.length, 1);
});

test('traverses only one hop from seed chunks', () => {
  const result = expandCitationCandidates({
    active: true,
    relevantChunks: [{ paperId: 'seed-1' }],
    citationEdges: [
      { from: 'seed-1', to: 'mid-1' },
      { from: 'mid-1', to: 'far-1' },
      { from: 'other-1', to: 'seed-1' }
    ]
  });
  assert.equal(result.didExpand, true);
  assert.equal(result.addedCount, 2);
  assert.equal(result.candidates.length, 2);
  const byId = mapById(result.candidates);
  assert.equal(byId['mid-1'].citee, true);
  assert.equal(byId['other-1'].citer, true);
  assert.equal(byId['far-1'], undefined);
});

test('merges citers and citees for one candidate', () => {
  const result = expandCitationCandidates({
    active: true,
    relevantChunks: [{ paperId: 's1' }, { paperId: 's2' }],
    citationEdges: [
      { from: 's1', to: 'n', toDoi: 'doi-n' },
      { from: 's2', to: 'n' },
      { from: 'n', to: 's1' },
      { from: 's1', to: 's2' }
    ]
  });
  assert.equal(result.didExpand, true);
  assert.equal(result.addedCount, 1);
  assert.equal(result.candidates.length, 1);
  const candidate = result.candidates[0];
  assert.equal(candidate.paperId, 'n');
  assert.equal(candidate.citer, true);
  assert.equal(candidate.citee, true);
  assert.equal(candidate.doi, 'doi-n');
  assert.equal(candidate.seedPaperIds.length, 2);
  assert.equal(candidate.seedPaperIds.includes('s1'), true);
  assert.equal(candidate.seedPaperIds.includes('s2'), true);
});

test('ignores malformed edges', () => {
  const result = expandCitationCandidates({
    active: true,
    relevantChunks: [{ paperId: 's' }],
    citationEdges: [null, { from: '', to: 's' }, { from: 's', to: '  ' }, { from: 'x' }],
    candidates: [{ paperId: 'c' }]
  });
  assert.equal(result.didExpand, true);
  assert.equal(result.addedCount, 0);
  assert.equal(result.candidates.length, 1);
});

export async function runtimeCheck(ctx, assert) {
  const nonce = globalThis.crypto.randomUUID();
  const seed = 'rt-seed-' + nonce;
  const citer = 'rt-citer-' + nonce;
  const citee = 'rt-citee-' + nonce;
  const signal = new AbortController().signal;

  const callId = 'call-expand-' + nonce;
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: 'medCitationGraph',
      arguments: JSON.stringify({
        action: 'expand',
        relevantChunks: [{ chunkId: 'chunk-' + nonce, paperId: seed }],
        citationEdges: [
          { from: citer, to: seed, fromDoi: 'doi-citer-' + nonce },
          { from: seed, to: citee, toDoi: 'doi-citee-' + nonce }
        ]
      })
    }],
    signal
  });
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit, 'expand result exists');
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  const value = item.value;
  assert.equal(value.active, true);
  assert.equal(value.didExpand, true);
  assert.equal(value.addedCount, 2);
  const citerCandidate = value.candidates.find((candidate) => candidate.paperId === citer);
  assert.ok(citerCandidate, 'citer candidate present');
  assert.equal(citerCandidate.citer, true);
  assert.equal(citerCandidate.citee, false);
  assert.equal(citerCandidate.doi, 'doi-citer-' + nonce);
  const citeeCandidate = value.candidates.find((candidate) => candidate.paperId === citee);
  assert.ok(citeeCandidate, 'citee candidate present');
  assert.equal(citeeCandidate.citee, true);
  assert.equal(citeeCandidate.doi, 'doi-citee-' + nonce);

  const readId = 'call-read-' + nonce;
  const readBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: readId, name: 'medCitationGraph', arguments: JSON.stringify({ action: 'read' }) }],
    signal
  });
  const readHit = readBatch.results.find((entry) => entry.callId === readId);
  assert.ok(readHit, 'read result exists');
  const readItem = readHit.result;
  assert.equal(readItem.isError, false, readItem.error?.message);
  const readValue = readItem.value;
  assert.equal(readValue.active, true);
  assert.equal(readValue.pending, false);
  assert.ok(readValue.candidates.some((candidate) => candidate.paperId === citer && candidate.citer === true), 'expanded candidate persisted in host state');

  const emptyId = 'call-empty-' + nonce;
  const emptyBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: emptyId,
      name: 'medCitationGraph',
      arguments: JSON.stringify({ action: 'expand', relevantChunks: [], citationEdges: [] })
    }],
    signal
  });
  const emptyHit = emptyBatch.results.find((entry) => entry.callId === emptyId);
  assert.ok(emptyHit, 'empty seed result exists');
  const emptyItem = emptyHit.result;
  assert.equal(emptyItem.isError, false, emptyItem.error?.message);
  const emptyValue = emptyItem.value;
  assert.equal(emptyValue.didExpand, false);
  assert.equal(emptyValue.addedCount, 0);
  assert.equal(emptyValue.pending, false);
  assert.ok(emptyValue.candidates.some((candidate) => candidate.paperId === citer), 'previous candidates kept when not triggered');

  const badId = 'call-bad-' + nonce;
  const badBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: badId,
      name: 'medCitationGraph',
      arguments: JSON.stringify({ action: 'expand', relevantChunks: [{ chunkId: 'missing-paper' }] })
    }],
    signal
  });
  const badHit = badBatch.results.find((entry) => entry.callId === badId);
  assert.ok(badHit, 'invalid input result exists');
  assert.equal(badHit.result.isError, true, 'invalid chunk input must fail schema validation');
  assert.ok(badHit.result.error, 'tool error payload exists');
}
