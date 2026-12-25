// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { name, toolName, inject, createLoopState, stepReasoningLoop } from './index.mjs';

const R1 = { action: 'focus-1', reasoning: 'synthetic evidence one', decision: 'continue' };
const R2 = { action: 'focus-2', reasoning: 'synthetic evidence two', decision: 'summarize' };

test('positive', () => {
  assert.equal(name, 'reasoning-loop-memory-control');
  assert.deepEqual(inject, ['tools']);
  const start = createLoopState();
  assert.deepEqual(start.memory, []);
  assert.equal(start.frozen, false);
  assert.equal(start.handoff, null);
  const first = stepReasoningLoop(start, R1);
  assert.equal(first.result.accepted, true);
  assert.equal(first.result.frozen, false);
  assert.equal(first.result.handoff, null);
  assert.equal(first.result.continue.entry, 'evidence-acquisition');
  assert.equal(first.result.continue.nextRound, 2);
  assert.deepEqual(first.result.memory, [R1]);
  assert.deepEqual(first.result.continue.contextMemory, [R1]);
  assert.deepEqual(first.state.memory, [R1]);
  assert.equal(first.state.frozen, false);
  assert.deepEqual(start.memory, []);
  const second = stepReasoningLoop(first.state, R2);
  assert.equal(second.result.accepted, true);
  assert.equal(second.result.decision, 'summarize');
  assert.equal(second.result.frozen, true);
  assert.equal(second.result.continue, null);
  assert.deepEqual(second.result.memory, [R1, R2]);
  assert.equal(second.result.handoff.to, 'SUM');
  assert.deepEqual(second.result.handoff.reasoningChain, [R1, R2]);
  assert.deepEqual(second.state.memory, [R1, R2]);
  assert.equal(second.state.frozen, true);
});

test('negative', () => {
  const frozen = stepReasoningLoop(createLoopState(), R2).state;
  const late = stepReasoningLoop(frozen, { action: 'focus-3', reasoning: 'late synthetic evidence', decision: 'continue' });
  assert.equal(late.result.accepted, false);
  assert.equal(late.result.reason, 'loop-already-frozen');
  assert.equal(late.result.frozen, true);
  assert.equal(late.result.continue, null);
  assert.deepEqual(late.result.memory, [R2]);
  assert.deepEqual(late.state.memory, [R2]);
  assert.equal(late.result.handoff.to, 'SUM');
  assert.deepEqual(late.result.handoff.reasoningChain, [R2]);
  assert.deepEqual(frozen.memory, [R2]);
});

test('seeded-memory-and-bounds', () => {
  const seed = { action: 'seed-focus', reasoning: 'seeded synthetic evidence', decision: 'continue' };
  const seeded = createLoopState([seed]);
  assert.deepEqual(seeded.memory, [seed]);
  const nextRound = { action: 'next-focus', reasoning: 'next synthetic evidence', decision: 'continue' };
  const continued = stepReasoningLoop(seeded, nextRound);
  assert.equal(continued.result.continue.nextRound, 3);
  assert.deepEqual(continued.result.memory, [seed, nextRound]);
  const terminal = { action: 'final-focus', reasoning: 'terminal synthetic evidence', decision: 'summarize' };
  const stopped = stepReasoningLoop(seeded, terminal);
  assert.equal(stopped.result.frozen, true);
  assert.deepEqual(stopped.result.memory, [seed, terminal]);
  assert.deepEqual(stopped.result.handoff.reasoningChain, [seed, terminal]);
});

test('invalid-inputs', () => {
  const base = createLoopState();
  assert.throws(() => stepReasoningLoop(base, { action: '', reasoning: 'x', decision: 'continue' }));
  assert.throws(() => stepReasoningLoop(base, { action: 'a', reasoning: 'x', decision: 'pause' }));
  assert.throws(() => createLoopState('not-an-array'));
  assert.throws(() => stepReasoningLoop({ memory: [], frozen: 'no' }, R1));
});

export async function runtimeCheck(ctx, assert) {
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tool definitions array is available');
  assert.ok(defs.some((def) => def.name === toolName), 'reasoningLoopMemoryControl tool is registered');
  const loopId = `rc-${globalThis.crypto.randomUUID()}`;
  const call = async (args) => {
    const callId = `call-${globalThis.crypto.randomUUID()}`;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'tool call result exists');
    return hit.result;
  };
  const round1 = { action: 'synthetic-focus-1', reasoning: 'synthetic evidence one', decision: 'continue', loopId };
  const item1 = await call(round1);
  assert.equal(item1.isError, false, item1.error?.message);
  const first = item1.value;
  assert.equal(first.accepted, true);
  assert.equal(first.frozen, false);
  assert.equal(first.handoff, null);
  assert.equal(first.memory.length, 1);
  assert.equal(JSON.stringify(first.memory[0]), JSON.stringify({ action: 'synthetic-focus-1', reasoning: 'synthetic evidence one', decision: 'continue' }));
  assert.equal(first.continue.entry, 'evidence-acquisition');
  assert.equal(first.continue.nextRound, 2);
  assert.equal(JSON.stringify(first.continue.contextMemory), JSON.stringify(first.memory));
  const round2 = { action: 'synthetic-focus-2', reasoning: 'synthetic evidence two', decision: 'summarize', loopId };
  const item2 = await call(round2);
  assert.equal(item2.isError, false, item2.error?.message);
  const second = item2.value;
  assert.equal(second.accepted, true);
  assert.equal(second.frozen, true);
  assert.equal(second.continue, null);
  assert.equal(second.memory.length, 2);
  assert.equal(second.handoff.to, 'SUM');
  assert.equal(JSON.stringify(second.handoff.reasoningChain), JSON.stringify(second.memory));
  const item3 = await call({ action: 'synthetic-focus-3', reasoning: 'late synthetic evidence', decision: 'continue', loopId });
  assert.equal(item3.isError, false, item3.error?.message);
  const late = item3.value;
  assert.equal(late.accepted, false);
  assert.equal(late.reason, 'loop-already-frozen');
  assert.equal(late.continue, null);
  assert.equal(JSON.stringify(late.memory), JSON.stringify(second.memory));
  const badItem = await call({ action: 'bad-focus', reasoning: 'bad synthetic evidence', decision: 'pause', loopId });
  assert.equal(badItem.isError, true);
  assert.ok(badItem.error, 'invalid decision is rejected by the tool contract');
}
