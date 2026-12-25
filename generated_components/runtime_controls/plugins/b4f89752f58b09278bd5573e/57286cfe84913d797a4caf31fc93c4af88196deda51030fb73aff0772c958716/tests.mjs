// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TAPP, evaluateCandidate, maxReferenceSimilarity } from './index.mjs';

const requested = 'synthetic-mug';
const refs = [[1, 0]];
const boundaryEmbedding = [0.6, 0.8];
const belowEmbedding = [0.5, 0.866025403835085];

test('positive', () => {
  const decision = evaluateCandidate({
    requestedCategory: requested,
    detections: [
      { category: requested, confidence: 0.3, embedding: [0, 1], cropId: 'crop-low' },
      { category: requested, confidence: 0.93, embedding: boundaryEmbedding, cropId: 'crop-high' }
    ],
    referenceEmbeddings: refs,
    contextStability: true,
    anchorDetected: true
  });
  assert.equal(decision.accepted, true);
  assert.equal(decision.verficationStatus, 'ACCEPTED');
  assert.equal(decision.selectedCropId, 'crop-high');
  assert.ok(Math.abs(decision.S - 0.6) < 1e-12);
});

test('negative', () => {
  const decision = evaluateCandidate({
    requestedCategory: requested,
    detections: [{ category: requested, confidence: 0.93, embedding: boundaryEmbedding, cropId: 'crop-high' }],
    referenceEmbeddings: refs,
    contextStability: true,
    anchorDetected: false
  });
  assert.equal(decision.accepted, false);
  assert.equal(decision.verficationStatus, 'NOT_VERIFIED');
});

test('below threshold is not verified', () => {
  const decision = evaluateCandidate({
    requestedCategory: requested,
    detections: [{ category: requested, confidence: 0.9, embedding: belowEmbedding }],
    referenceEmbeddings: refs,
    contextStability: false,
    anchorDetected: true
  });
  assert.equal(decision.accepted, false);
  assert.equal(decision.verficationStatus, 'NOT_VERIFIED');
});

test('requested category mismatch is not verified', () => {
  const decision = evaluateCandidate({
    requestedCategory: requested,
    detections: [{ category: 'synthetic-book', confidence: 0.9, embedding: boundaryEmbedding }],
    referenceEmbeddings: refs,
    contextStability: false,
    anchorDetected: true
  });
  assert.equal(decision.accepted, false);
  assert.equal(decision.verficationStatus, 'NOT_VERIFIED');
});

test('context movable target does not require anchor', () => {
  const decision = evaluateCandidate({
    requestedCategory: requested,
    detections: [{ category: requested, confidence: 0.9, embedding: [1, 0] }],
    referenceEmbeddings: refs,
    contextStability: false,
    anchorDetected: false
  });
  assert.equal(decision.accepted, true);
  assert.equal(decision.verficationStatus, 'ACCEPTED');
});

test('top level candidate embedding can supply selected embed', () => {
  const decision = evaluateCandidate({
    requestedCategory: requested,
    detections: [{ category: requested, confidence: 0.88 }],
    candidateEmbedding: [1, 0],
    referenceEmbeddings: [[0.6, 0.8]],
    contextStability: false,
    anchorDetected: false
  });
  assert.equal(decision.accepted, true);
  assert.equal(decision.verficationStatus, 'ACCEPTED');
  assert.ok(Math.abs(decision.S - 0.6) < 1e-12);
});

test('gate disabled never accepts even when all conditions hold', () => {
  const decision = evaluateCandidate({
    requestedCategory: requested,
    detections: [{ category: requested, confidence: 0.93, embedding: boundaryEmbedding }],
    referenceEmbeddings: refs,
    contextStability: true,
    anchorDetected: true
  }, { gateEnabled: false });
  assert.equal(decision.accepted, false);
  assert.equal(decision.verficationStatus, 'NOT_VERIFIED');
  assert.equal(decision.reason, 'GATE_DISENABLED');
});

test('no detections is not verified', () => {
  const decision = evaluateCandidate({
    requestedCategory: requested,
    detections: [],
    referenceEmbeddings: refs,
    contextStability: true,
    anchorDetected: true
  });
  assert.equal(decision.accepted, false);
  assert.equal(decision.verficationStatus, 'NOT_VERIFIED');
});

test('invalid embeddings and reference bank fail closed by rejecting input', () => {
  assert.equal(TAPP, 0.6);
  assert.throws(() => maxReferenceSimilarity([0, 0], [[1, 0]]));
  assert.throws(() => maxReferenceSimilarity([1, 0, 0], [[1, 0]]));
  assert.throws(() => maxReferenceSimilarity([1, 0], [
    [1, 0], [1, 0], [1, 0], [1, 0], [1, 0], [1, 0], [1, 0], [1, 0], [1, 0]
  ]));
  assert.throws(() => evaluateCandidate({
    requestedCategory: requested,
    detections: [{ category: requested, confidence: 0.9 }],
    referenceEmbeddings: refs,
    contextStability: false,
    anchorDetected: false
  }));
});

export async function runtimeCheck(ctx, assert) {
  const toolName = 'candidate-acceptance-gate';
  const gateService = (typeof ctx.reflect?.get === 'function' ? ctx.reflect.get('candidateAcceptanceGate') : undefined) ?? ctx.candidateAcceptanceGate;
  const requestCategory = 'synthetic-target-' + globalThis.crypto.randomUUID();
  const baseInput = {
    requestedCategory: requestCategory,
    detections: [{ category: requestCategory, confidence: 0.95, cropId: 'runtime-crop', embedding: [0.6, 0.8] }],
    referenceEmbeddings: [[1, 0]],
    contextStability: true,
    anchorDetected: true
  };
  async function runTool(input) {
    const id = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name: toolName, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find(result => result.callId === id);
    assert.ok(hit, 'candidate gate tool result must exist');
    return hit.result;
  }
  const positive = await runTool(baseInput);
  assert.equal(positive.isError, false, positive.error?.message);
  assert.equal(positive.value.accepted, true);
  assert.equal(positive.value.verficationStatus, 'ACCEPTED');
  if (gateService && typeof gateService.isAccepted === 'function') {
    assert.equal(gateService.isAccepted(), true, 'gate service follows accepted decision');
  }
  const negative = await runTool({ ...baseInput, anchorDetected: false });
  assert.equal(negative.isError, false, negative.error?.message);
  assert.equal(negative.value.accepted, false);
  assert.equal(negative.value.verficationStatus, 'NOT_VERIFIED');
  if (gateService && typeof gateService.isAccepted === 'function') {
    assert.equal(gateService.isAccepted(), false, 'gate service follows NOT_VERIFIED decision');
    assert.equal(gateService.read().verficationStatus, 'NOT_VERIFIED');
  }
}
