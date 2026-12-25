// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore, writeSessionMemory, buildMemoryPrompt, resolveClientId } from './index.mjs';

const TOOL_NAME = 'medContextMemory_endSession';

function fixture() {
  return {
    clientId: 'client-pos',
    sessionId: 'session-pos-1',
    turns: [
      { role: 'client', content: 'first utterance' },
      { role: 'counselor', content: 'first reflection' }
    ],
    memory: {
      summary: 'positive summary one',
      clientState: 'positive client state one',
      goals: ['positive goal one'],
      unresolvedThemes: ['positive theme one']
    }
  };
}

test('positive', () => {
  const store = createMemoryStore();
  const payload = fixture();
  assert.equal(buildMemoryPrompt(store, payload.clientId), '');
  const written = writeSessionMemory(store, payload);
  assert.equal(written.ok, true);
  assert.equal(written.memory.turnCount, 2);
  assert.equal(written.memory.clientId, 'client-pos');
  const text = buildMemoryPrompt(store, payload.clientId);
  assert.ok(text.includes('[medContextMemory:Mu]'));
  assert.ok(text.includes('positive summary one'));
  assert.ok(text.includes('positive client state one'));
  assert.ok(text.includes('positive goal one'));
  assert.ok(text.includes('positive theme one'));
  assert.ok(text.includes('session-pos-1'));
});

test('negative', () => {
  const store = createMemoryStore();
  const payload = fixture();
  payload.clientId = 'client-neg';
  payload.sessionId = 'session-neg-1';
  assert.equal(buildMemoryPrompt(store, payload.clientId), '');
  const rejected = writeSessionMemory(store, {
    clientId: payload.clientId,
    sessionId: payload.sessionId,
    turns: [],
    memory: payload.memory
  });
  assert.equal(rejected.ok, false);
  assert.ok(typeof rejected.reason === 'string');
  assert.equal(buildMemoryPrompt(store, payload.clientId), '');
});

test('overwrites same client and isolates clients', () => {
  const store = createMemoryStore();
  const first = fixture();
  first.clientId = 'client-a';
  first.sessionId = 'session-a1';
  assert.equal(writeSessionMemory(store, first).ok, true);
  const other = fixture();
  other.clientId = 'client-b';
  other.sessionId = 'session-b1';
  other.memory.summary = 'other summary';
  other.memory.clientState = 'other state';
  other.memory.goals = ['other goal'];
  other.memory.unresolvedThemes = ['other theme'];
  assert.equal(writeSessionMemory(store, other).ok, true);
  const second = fixture();
  second.clientId = 'client-a';
  second.sessionId = 'session-a2';
  second.memory.summary = 'second summary';
  second.memory.clientState = 'second state';
  second.memory.goals = ['second goal'];
  second.memory.unresolvedThemes = ['second theme'];
  assert.equal(writeSessionMemory(store, second).ok, true);
  const textA = buildMemoryPrompt(store, 'client-a');
  const textB = buildMemoryPrompt(store, 'client-b');
  assert.ok(textA.includes('second summary'));
  assert.ok(!textA.includes('positive summary one'));
  assert.ok(textB.includes('other summary'));
  assert.ok(!textB.includes('second summary'));
});

test('invalid updates are rejected without writes', () => {
  const store = createMemoryStore();
  const good = fixture();
  good.clientId = 'client-invalid';
  const cases = [
    { ...good, clientId: '   ' },
    { ...good, turns: [] },
    { ...good, memory: { ...good.memory, summary: '' } },
    { ...good, memory: { ...good.memory, goals: 'not-array' } },
    { ...good, memory: { ...good.memory, goals: [''] } }
  ];
  for (const item of cases) {
    assert.equal(writeSessionMemory(store, item).ok, false);
  }
  assert.equal(buildMemoryPrompt(store, 'client-invalid'), '');
});

test('resolves client from assembly context or session mapping', () => {
  const store = createMemoryStore();
  const payload = fixture();
  payload.clientId = 'client-map';
  payload.sessionId = 'session-map';
  assert.equal(writeSessionMemory(store, payload).ok, true);
  assert.equal(resolveClientId(store, { clientId: 'client-direct' }), 'client-direct');
  assert.equal(resolveClientId(store, { sessionId: 'session-map' }), 'client-map');
  assert.equal(resolveClientId(store, { agent: { session: { id: 'session-map' } } }), 'client-map');
  assert.equal(resolveClientId(store, { session: { metadata: { clientId: 'nested-client' } } }), 'nested-client');
  assert.equal(resolveClientId(store, {}), null);
});

test('empty goal and theme lists are allowed', () => {
  const store = createMemoryStore();
  const payload = fixture();
  payload.clientId = 'client-empty';
  payload.memory.goals = [];
  payload.memory.unresolvedThemes = [];
  assert.equal(writeSessionMemory(store, payload).ok, true);
  const text = buildMemoryPrompt(store, 'client-empty');
  assert.ok(text.includes('(none)'));
});

export async function runtimeCheck(ctx, assert) {
  const uid = (prefix) => prefix + '-' + globalThis.crypto.randomUUID();
  const callTool = async (input) => {
    const callId = uid('call');
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'tool result is missing');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };
  const clientA = uid('medCM-clientA');
  const clientB = uid('medCM-clientB');
  const sessionA = uid('medCM-sessionA');
  const summaryA = uid('medCM-summaryA');
  const stateA = uid('medCM-stateA');
  const goalA = uid('medCM-goalA');
  const themeA = uid('medCM-themeA');
  const payloadA = {
    clientId: clientA,
    sessionId: sessionA,
    turns: [
      { role: 'client', content: 'synthetic test turn one' },
      { role: 'counselor', content: 'synthetic test turn two' }
    ],
    memory: {
      summary: summaryA,
      clientState: stateA,
      goals: [goalA],
      unresolvedThemes: [themeA]
    }
  };
  const before = JSON.stringify(await ctx.systemPrompt.assemble({ clientId: clientA, sessionId: sessionA }));
  assert.ok(!before.includes(summaryA), 'memory must not be injected before the session-boundary update');
  const value = await callTool(payloadA);
  assert.equal(value.ok, true, value.reason);
  assert.equal(value.memory.clientId, clientA);
  assert.equal(value.memory.turnCount, 2);
  const after = JSON.stringify(await ctx.systemPrompt.assemble({ clientId: clientA, sessionId: sessionA }));
  assert.ok(after.includes('[medContextMemory:Mu]'), 'Mu marker missing from assembled prompt');
  assert.ok(after.includes(summaryA), 'summary missing from assembled prompt');
  assert.ok(after.includes(stateA), 'client state missing from assembled prompt');
  assert.ok(after.includes(goalA), 'goal missing from assembled prompt');
  assert.ok(after.includes(themeA), 'unresolved theme missing from assembled prompt');
  const other = JSON.stringify(await ctx.systemPrompt.assemble({ clientId: clientB }));
  assert.ok(!other.includes(summaryA), 'client B must not receive client A memory');
  const bad = await callTool({
    clientId: clientA,
    sessionId: uid('medCM-badSession'),
    turns: [],
    memory: payloadA.memory
  });
  assert.equal(bad.ok, false);
  const afterBad = JSON.stringify(await ctx.systemPrompt.assemble({ clientId: clientA, sessionId: sessionA }));
  assert.ok(afterBad.includes(summaryA), 'rejected boundary must not remove the existing Mu');
  const summaryA2 = uid('medCM-summaryA2');
  const payloadA2 = {
    ...payloadA,
    sessionId: uid('medCM-sessionA2'),
    turns: [{ role: 'client', content: 'synthetic second session turn' }],
    memory: { ...payloadA.memory, summary: summaryA2 }
  };
  const value2 = await callTool(payloadA2);
  assert.equal(value2.ok, true, value2.reason);
  assert.equal(value2.memory.turnCount, 1);
  const after2 = JSON.stringify(await ctx.systemPrompt.assemble({ clientId: clientA, sessionId: payloadA2.sessionId }));
  assert.ok(after2.includes(summaryA2), 'updated Mu must appear in the next assembly');
  assert.ok(!after2.includes(summaryA), 'previous summary must not remain after overwrite');
}
