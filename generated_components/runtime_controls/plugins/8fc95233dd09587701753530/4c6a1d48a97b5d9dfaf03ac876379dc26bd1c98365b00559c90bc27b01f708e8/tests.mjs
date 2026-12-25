// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  makePolicy,
  createPatientMemory,
  normalizeVector,
  cosSim,
  maxCosSim,
  wordCount,
  containsKeyword,
  evaluateCandidate,
  updatePatientMemory,
  retrieveMemory
} from './index.mjs';

test('positive', () => {
  const policy = makePolicy({ threshold: 0.9, minWords: 3, keywords: ['finding'] });
  const empty = createPatientMemory();
  const result = updatePatientMemory(empty, {
    id: 'positive-1',
    patientId: 'patient-1',
    sessionId: 'session-1',
    timestamp: '2026-01-01T00:00:00.000Z',
    query: 'query-1',
    response: 'There is a clear finding in the lung.',
    decision: 'accepted',
    visualVector: [3, 4],
    imageRef: 'image-1',
    imageDescription: 'chest image'
  }, policy);
  assert.equal(result.accepted, true);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.memory.episodic.length, 1);
  assert.equal(result.memory.visual.length, 1);
  assert.deepEqual(result.memory.episodic[0].vector, [0.6, 0.8]);
  assert.equal(empty.episodic.length, 0);
  const retrieved = retrieveMemory(result.memory, [3, 4], 5);
  assert.equal(retrieved.length, 1);
  assert.equal(retrieved[0].record.id, 'positive-1');
  assert.equal(retrieved[0].score, 1);
});

test('negative', () => {
  const policy = makePolicy({ threshold: 0.9, minWords: 3, keywords: ['finding'] });
  const baseRecord = { id: 'base-1', vector: [1, 0], response: 'There is a finding in the lung.' };
  const base = {
    episodic: [baseRecord],
    visual: [baseRecord]
  };
  const result = updatePatientMemory(base, {
    id: 'negative-1',
    patientId: 'patient-1',
    sessionId: 'session-1',
    query: 'query-2',
    response: 'There is another finding in the lung.',
    visualVector: [1, 0]
  }, policy);
  assert.equal(result.accepted, false);
  assert.ok(result.reasons.includes('not_novel'));
  assert.equal(result.memory.episodic.length, 1);
  assert.equal(result.memory.visual.length, 1);
  assert.equal(base.episodic.length, 1);
  const retrieved = retrieveMemory(result.memory, [1, 0], 5);
  assert.equal(retrieved.length, 1);
  assert.equal(retrieved[0].record.id, 'base-1');
});

test('threshold_strict', () => {
  const policy = makePolicy({ threshold: 1, minWords: 1, keywords: ['finding'] });
  const baseRecord = { id: 'base', vector: [1, 0], response: 'finding' };
  const base = {
    episodic: [baseRecord],
    visual: [baseRecord]
  };
  const atThreshold = updatePatientMemory(base, {
    id: 'at-threshold',
    response: 'a finding',
    visualVector: [1, 0]
  }, policy);
  assert.equal(atThreshold.accepted, false);
  assert.ok(atThreshold.reasons.includes('not_novel'));
  const below = updatePatientMemory(base, {
    id: 'below-threshold',
    response: 'a finding',
    visualVector: [1, 1]
  }, policy);
  assert.equal(below.accepted, true);
  assert.equal(below.memory.episodic.length, 2);
});

test('length_and_keyword', () => {
  const policy = makePolicy({ threshold: 0.9, minWords: 2, keywords: ['finding'] });
  const empty = createPatientMemory();
  const short = updatePatientMemory(empty, {
    id: 'short-1',
    response: 'finding',
    visualVector: [1, 0]
  }, policy);
  assert.equal(short.accepted, false);
  assert.deepEqual(short.reasons, ['too_short']);
  const missing = updatePatientMemory(empty, {
    id: 'missing-1',
    response: 'there is nothing here',
    visualVector: [1, 0]
  }, policy);
  assert.equal(missing.accepted, false);
  assert.deepEqual(missing.reasons, ['missing_keyword']);
  const valid = updatePatientMemory(empty, {
    id: 'valid-1',
    response: 'one finding here',
    visualVector: [1, 0]
  }, policy);
  assert.equal(valid.accepted, true);
});

test('invalid_vector_and_normalization', () => {
  assert.deepEqual(normalizeVector([0, 0]), { ok: false, reason: 'vector_zero', vector: null });
  assert.deepEqual(normalizeVector([3, 4]), { ok: true, vector: [0.6, 0.8] });
  assert.deepEqual(normalizeVector('bad'), { ok: false, reason: 'vector_missing', vector: null });
  assert.equal(cosSim([1, 0], [0, 1]), 0);
  assert.equal(cosSim([1, 0], [1, 0]), 1);
  assert.equal(cosSim([1, 0], [1]), null);
  assert.equal(maxCosSim([1, 0], [[0, 1], [0.6, 0.8]]), 0.6);
  assert.equal(wordCount('  one   two '), 2);
  assert.equal(wordCount(''), 0);
  assert.equal(containsKeyword('A Finding', ['finding']), true);
  assert.equal(containsKeyword('nothing', ['finding']), false);
  const policy = makePolicy({ threshold: 0.9, minWords: 1, keywords: ['finding'] });
  const invalid = evaluateCandidate({ response: 'a finding', visualVector: [0, 0], memoryVectors: [] }, policy);
  assert.equal(invalid.accepted, false);
  assert.deepEqual(invalid.reasons, ['invalid_vector']);
  const first = evaluateCandidate({ response: 'a finding', visualVector: [1, 0], memoryVectors: [] }, policy);
  assert.equal(first.accepted, true);
});

test('retrieve_topK', () => {
  const memory = {
    episodic: [
      { id: 'a', vector: [1, 0], response: 'a finding' },
      { id: 'b', vector: [0.8, 0.6], response: 'b finding' }
    ],
    visual: []
  };
  const found = retrieveMemory(memory, [1, 0], 2);
  assert.deepEqual(found.map((item) => item.record.id), ['a', 'b']);
  assert.equal(found[0].score, 1);
  assert.ok(found[1].score > 0.7 && found[1].score < 0.9);
});

export async function runtimeCheck(ctx, assert) {
  const suffix = globalThis.crypto.randomUUID();
  const sessionId = 'med-eval-session-' + suffix;
  const patientId = 'med-eval-patient-' + suffix;
  const runTool = async (input) => {
    const callId = 'med-eval-call-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: 'medMemEvalFeedback',
        arguments: JSON.stringify(input)
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'tool result for call');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  const before = await runTool({ action: 'query', sessionId, patientId, queryVector: [1, 0], topK: 5 });
  assert.equal(before.count, 0);

  const interactionId = 'med-eval-interaction-' + suffix;
  const accepted = await runTool({
    action: 'submit',
    sessionId,
    patientId,
    id: interactionId,
    timestamp: '2026-01-01T00:00:00.000Z',
    query: 'query',
    response: 'A new finding is visible.',
    decision: 'accepted',
    imageRef: 'image-1',
    imageDescription: 'chest image',
    visualVector: [1, 0]
  });
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.written, true);
  assert.deepEqual(accepted.reasons, []);
  assert.equal(accepted.counts.episodic, 1);
  assert.equal(accepted.counts.visual, 1);

  const after = await runTool({ action: 'query', sessionId, patientId, queryVector: [1, 0], topK: 5 });
  assert.equal(after.count, 1);
  assert.equal(after.items[0].id, interactionId);
  assert.equal(after.contextText.includes('A new finding is visible.'), true);

  const skipped = await runTool({
    action: 'submit',
    sessionId,
    patientId,
    id: 'med-eval-repeat-' + suffix,
    query: 'query',
    response: 'Another finding is visible repeatedly.',
    decision: 'accepted',
    visualVector: [1, 0]
  });
  assert.equal(skipped.accepted, false);
  assert.ok(skipped.reasons.includes('not_novel'));
  assert.equal(skipped.counts.episodic, 1);
  const afterSkip = await runTool({ action: 'query', sessionId, patientId, queryVector: [1, 0], topK: 5 });
  assert.equal(afterSkip.count, 1);
  assert.equal(afterSkip.items[0].id, interactionId);

  const badSession = sessionId + '-bad';
  const missingKeyword = await runTool({
    action: 'submit',
    sessionId: badSession,
    patientId: 'bad',
    id: 'med-eval-missing-' + suffix,
    response: 'No notable abnormal changes.',
    visualVector: [1, 0]
  });
  assert.equal(missingKeyword.accepted, false);
  assert.ok(missingKeyword.reasons.includes('missing_keyword'));
  assert.equal(missingKeyword.counts.episodic, 0);
  const badQuery = await runTool({ action: 'query', sessionId: badSession, patientId: 'bad', queryVector: [1, 0] });
  assert.equal(badQuery.count, 0);

  const tooShort = await runTool({
    action: 'submit',
    sessionId: sessionId + '-short',
    patientId: 'short',
    id: 'med-eval-short-' + suffix,
    response: '',
    visualVector: [1, 0]
  });
  assert.equal(tooShort.accepted, false);
  assert.ok(tooShort.reasons.includes('too_short'));
  assert.ok(tooShort.reasons.includes('missing_keyword'));
}