// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  toolName,
  createPipelineState,
  processPipeline,
  eventToPipelineInput,
  applyEvent
} from './index.mjs';

test('positive', () => {
  const input = {
    evidence: [
      { id: 'ev-positive-keep', text: 'relevant synthetic evidence' },
      { id: 'ev-positive-drop', text: 'irregular synthetic evidence', relevant: false }
    ]
  };
  const result = processPipeline(createPipelineState(), input, true);
  assert.deepEqual(result.downstreamEvidence, [
    { id: 'ev-positive-keep', text: 'relevant synthetic evidence' }
  ]);
  assert.deepEqual(result.excludedIds, ['ev-positive-drop']);
  assert.deepEqual(result.removedIds, ['ev-positive-drop']);
});

test('negative', () => {
  const input = {
    evidence: [
      { id: 'ev-positive-keep', text: 'relevant synthetic evidence' },
      { id: 'ev-positive-drop', text: 'irregular synthetic evidence', relevant: false }
    ]
  };
  const result = processPipeline(createPipelineState(), input, false);
  assert.deepEqual(result.downstreamEvidence, [
    { id: 'ev-positive-keep', text: 'relevant synthetic evidence' },
    { id: 'ev-positive-drop', text: 'irregular synthetic evidence', relevant: false }
  ]);
  assert.deepEqual(result.excludedIds, []);
  assert.deepEqual(result.removedIds, []);
});

test('removed-evidence-stays-out-of-downstream', () => {
  const first = processPipeline(createPipelineState(), {
    evidence: [
      { id: 'e1', text: 'one' },
      { id: 'e2', text: 'two' },
      { id: 'e3', text: 'three' }
    ]
  }, true);
  assert.deepEqual(first.downstreamEvidence.map((item) => item.id), ['e1', 'e2', 'e3']);

  const second = processPipeline(first.state, {
    evidence: [
      { id: 'e2', text: 'two-reoffered' },
      { id: 'e3', text: 'three-marked', relevant: false },
      { id: 'e4', text: 'four' }
    ]
  }, true);
  assert.deepEqual(second.downstreamEvidence.map((item) => item.id), ['e1', 'e2', 'e4']);
  assert.deepEqual(second.excludedIds, ['e3']);
  assert.deepEqual(second.removedIds, ['e3']);

  const third = processPipeline(second.state, {
    evidence: [
      { id: 'e3', text: 'three-retry' },
      { id: 'e2', text: 'two-again' }
    ]
  }, true);
  assert.deepEqual(third.downstreamEvidence.map((item) => item.id), ['e1', 'e2', 'e4']);
  assert.deepEqual(third.excludedIds, ['e3']);
  assert.deepEqual(third.removedIds, ['e3']);
});

test('event-adapter-and-explicit-irrelevant-ids', () => {
  assert.deepEqual(
    eventToPipelineInput({ type: 'medgate/evidence/irrelevant', data: { evidenceId: 'ev-9' } }),
    { evidence: [], irrelevantIds: ['ev-9'] }
  );
  const bulk = {
    type: 'evidence/relevance-assessed',
    data: {
      evidence: [{ id: 'ev-a' }, { id: 'ev-b' }],
      irrelevantIds: ['ev-b']
    }
  };
  assert.deepEqual(eventToPipelineInput(bulk), {
    evidence: [{ id: 'ev-a' }, { id: 'ev-b' }],
    irrelevantIds: ['ev-b']
  });
  const viaEvent = applyEvent(createPipelineState(), bulk, true);
  assert.deepEqual(viaEvent.downstreamEvidence.map((item) => item.id), ['ev-a']);
  assert.deepEqual(viaEvent.removedIds, ['ev-b']);
  assert.equal(eventToPipelineInput({ type: 'turn/end' }), null);
});

test('invalid-inputs-are-rejected', () => {
  assert.throws(() => processPipeline(createPipelineState(), { evidence: [{ text: 'missing-id' }] }, true), /non-empty string id/);
  assert.throws(() => processPipeline(createPipelineState(), { evidence: 'not-an-array' }, true), /evidence array/);
  assert.throws(() => processPipeline(createPipelineState(), { evidence: [], irrelevantIds: [''] }, true), /non-empty strings/);
});

export async function runtimeCheck(ctx, assert) {
  const token = globalThis.crypto.randomUUID();
  const keepId = `medgate-keep-${token}`;
  const dropId = `medgate-drop-${token}`;
  const keep2Id = `medgate-keep2-${token}`;

  const callTool = async (input, callId) => {
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(input)
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, 'tool call result must exist');
    const entry = hit.result;
    assert.equal(entry.isError, false, entry.error?.message);
    return entry.value;
  };

  const first = await callTool({
    evidence: [
      { id: keepId, text: 'synthetic relevant evidence' },
      { id: dropId, text: 'synthetic irrelevent evidence', relevant: false }
    ]
  }, `medgate-call-${token}-1`);

  assert.equal(first.enabeld, true);
  const firstIds = first.downstreamEvidence.map((item) => item.id);
  assert.ok(firstIds.includes(keepId), 'relevant evidence should reach downstream');
  assert.ok(!firstIds.includes(dropId), 'irrelevant evidence must not reach downstream');
  assert.ok(first.excludedIds.includes(dropId), 'irrelevant evidence should be reported as excluded');
  assert.ok(first.removedIds.includes(dropId), 'irrelevant evidence should be in the removed set');

  const second = await callTool({
    evidence: [
      { id: dropId, text: 'synthetic irrelevent evidence reoffered' },
      { id: keep2Id, text: 'synthetic second relevant evidence' }
    ]
  }, `medgate-call-${token}-2`);

  const secondIds = second.downstreamEvidence.map((item) => item.id);
  assert.ok(secondIds.includes(keepId), 'previously retained evidence stays in the pipeline');
  assert.ok(secondIds.includes(keep2Id), 'new relevant evidence should reach downstream');
  assert.ok(!secondIds.includes(dropId), 'removed evidence stays out of downstream on reoffer');
  assert.ok(second.excludedIds.includes(dropId), 'reoffered removed evidence should be reported as excluded');
}
