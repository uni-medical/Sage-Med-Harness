// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TOOL_NAME,
  createTopicState,
  recordTopicTurn,
  evaluateTopicRotation,
  stepTopicTurn,
  renderTopicPrompt
} from './index.mjs';
test('positive', () => {
  const initial = createTopicState({ sessionId: 'pos-session', currentTopic: 'topic-a', topicList: ['topic-a', 'topic-b', 'topic-c'], sessionTurn: 4, topicTurns: 4 });
  const result = evaluateTopicRotation(initial, { resolution: true, selectedTopic: 'topic-b' });
  assert.equal(result.topicChanged, true);
  assert.equal(result.reason, 'topic-redirected');
  assert.equal(result.state.currentTopic, 'topic-b');
  assert.equal(result.state.topicTurns, 0);
  assert.equal(result.state.sessionTurn, 4);
  assert.equal(result.state.lastTopicUpdateTurn, 4);
  assert.equal(result.state.pendingRedirect, result.redirectMessage);
  assert.ok(result.redirectMessage.includes('topic-b'));
  assert.equal(initial.currentTopic, 'topic-a');
  const text = renderTopicPrompt(result.state);
  assert.ok(text.includes('topic-b'));
  assert.ok(text.includes('Guide the conversation naturally'));
});
test('negative', () => {
  const initial = createTopicState({ sessionId: 'neg-session', currentTopic: 'topic-a', topicList: ['topic-a', 'topic-b', 'topic-c'], sessionTurn: 4, topicTurns: 4 });
  const result = evaluateTopicRotation(initial, { resolution: false, selectedTopic: 'topic-b' });
  assert.equal(result.topicChanged, false);
  assert.equal(result.reason, 'topic-unresolved');
  assert.equal(result.state.currentTopic, 'topic-a');
  assert.equal(result.state.pendingRedirect, null);
  assert.equal(result.redirectMessage, null);
  const text = renderTopicPrompt(result.state);
  assert.ok(text.includes('Current topic: topic-a'));
  assert.ok(!text.includes('topic-b'));
  assert.ok(!text.includes('Guide the conversation naturally'));
});
test('threshold-and-cooldown', () => {
  const shallow = createTopicState({ sessionId: 'th-session', currentTopic: 'topic-a', topicList: ['topic-a', 'topic-b'], sessionTurn: 3, topicTurns: 3 });
  const blocked = evaluateTopicRotation(shallow, { resolution: true, selectedTopic: 'topic-b' });
  assert.equal(blocked.topicChanged, false);
  assert.equal(blocked.reason, 'topic-not-past-three-turns');
  const cooling = createTopicState({ sessionId: 'cool-session', currentTopic: 'topic-a', topicList: ['topic-a', 'topic-b', 'topic-c'], sessionTurn: 7, topicTurns: 4, lastTopicUpdateTurn: 4 });
  const wait = evaluateTopicRotation(cooling, { resolution: true, selectedTopic: 'topic-c' });
  assert.equal(wait.topicChanged, false);
  assert.equal(wait.reason, 'topic-change-cooldown');
  const cooled = createTopicState({ sessionId: 'cool-session', currentTopic: 'topic-a', topicList: ['topic-a', 'topic-b', 'topic-c'], sessionTurn: 8, topicTurns: 4, lastTopicUpdateTurn: 4 });
  const allowed = evaluateTopicRotation(cooled, { resolution: true, selectedTopic: 'topic-c' });
  assert.equal(allowed.topicChanged, true);
  assert.equal(allowed.state.currentTopic, 'topic-c');
  const outside = createTopicState({ sessionId: 'out-session', currentTopic: 'topic-a', topicList: ['topic-a', 'topic-b'], sessionTurn: 11, topicTurns: 4 });
  const stopped = evaluateTopicRotation(outside, { resolution: true, selectedTopic: 'topic-b' });
  assert.equal(stopped.topicChanged, false);
  assert.equal(stopped.reason, 'outside-ten-turn-window');
});
test('turn-advance-and-selection-gaps', () => {
  const start = createTopicState({ sessionId: 'turn-session', currentTopic: 'topic-a', topicList: ['topic-a', 'topic-b', 'topic-c'], sessionTurn: 3, topicTurns: 3 });
  const recorded = recordTopicTurn(start);
  assert.equal(recorded.sessionTurn, 4);
  assert.equal(recorded.topicTurns, 4);
  assert.equal(recorded.pendingRedirect, null);
  const stepped = stepTopicTurn(start, { resolution: true, selectedTopic: 'topic-b' });
  assert.equal(stepped.topicChanged, true);
  assert.equal(stepped.state.sessionTurn, 4);
  assert.equal(stepped.state.currentTopic, 'topic-b');
  const noSignal = stepTopicTurn(start, undefined);
  assert.equal(noSignal.topicChanged, false);
  assert.equal(noSignal.reason, 'missing-resolution');
  assert.equal(noSignal.state.sessionTurn, 4);
  assert.equal(noSignal.state.currentTopic, 'topic-a');
  const turn4 = recorded;
  const noSelection = evaluateTopicRotation(turn4, { resolution: true });
  assert.equal(noSelection.topicChanged, false);
  assert.equal(noSelection.reason, 'missing-selected-topic');
  assert.equal(noSelection.missing, 'selectedTopic');
  const outsideList = evaluateTopicRotation(turn4, { resolution: true, selectedTopic: 'topic-x' });
  assert.equal(outsideList.reason, 'selected-topic-not-in-list');
  const same = evaluateTopicRotation(turn4, { resolution: true, selectedTopic: 'topic-a' });
  assert.equal(same.reason, 'selected-topic-not-new');
  const changed = evaluateTopicRotation(turn4, { resolution: true, selectedTopic: 'topic-b' });
  const after = recordTopicTurn(changed.state);
  assert.equal(after.topicTurns, 1);
  assert.equal(after.pendingRedirect, null);
});
test('invalid-inputs', () => {
  assert.throws(() => createTopicState({ sessionId: 'bad', currentTopic: 'a', topicList: ['a'], sessionTurn: 2, topicTurns: 3 }), /topicTurns/);
  assert.throws(() => createTopicState({ sessionId: 'bad', currentTopic: 'a', topicList: [], sessionTurn: 2, topicTurns: 1 }), /topicList/);
  const valid = createTopicState({ sessionId: 'bad-input', currentTopic: 'topic-a', topicList: ['topic-a', 'topic-b'], sessionTurn: 4, topicTurns: 4 });
  assert.throws(() => evaluateTopicRotation(valid, { resolution: 'yes', selectedTopic: 'topic-b' }), /resolution/);
  assert.throws(() => evaluateTopicRotation(valid, { resolution: true, selectedTopic: 4 }), /selectedTopic/);
  assert.throws(() => evaluateTopicRotation(valid), /signal input/);
  assert.equal(renderTopicPrompt(null), '');
});
function assembledText(assembled) {
  return JSON.stringify(assembled?.sections ?? []) + String.fromCharCode(10) + JSON.stringify(assembled?.contexts ?? []);
}
async function callTool(ctx, assert, args) {
  const id = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: id, name: TOOL_NAME, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  const hit = batch && batch.results ? batch.results.find(r => r.callId === id) : undefined;
  assert.ok(hit, 'tool call result is missing');
  const item = hit.result;
  assert.equal(item.isError, false, item && item.error ? item.error.message : 'tool call failed');
  return item.value;
}
async function safeClear(ctx, sid) {
  try {
    const id = globalThis.crypto.randomUUID();
    await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: id, name: TOOL_NAME, arguments: JSON.stringify({ action: 'clear', sessionId: sid }) }],
      signal: new AbortController().signal
    });
  } catch (_error) {}
}
export async function runtimeCheck(ctx, assert) {
  const positiveId = 'dialog-gate-pos-' + globalThis.crypto.randomUUID();
  const negativeId = 'dialog-gate-neg-' + globalThis.crypto.randomUUID();
  try {
    const posConfig = await callTool(ctx, assert, { action: 'configure', sessionId: positiveId, currentTopic: 'topic-a', topicList: ['topic-a', 'topic-b', 'topic-c'], sessionTurn: 4, topicTurns: 4 });
    assert.equal(posConfig.accepted, true);
    assert.equal(posConfig.state.currentTopic, 'topic-a');
    const posSignal = await callTool(ctx, assert, { action: 'signal', sessionId: positiveId, resolution: true, selectedTopic: 'topic-b' });
    assert.equal(posSignal.accepted, true);
    assert.equal(posSignal.topicChanged, true);
    assert.equal(posSignal.state.currentTopic, 'topic-b');
    assert.equal(posSignal.state.pendingRedirect, posSignal.redirectMessage);
    assert.ok(posSignal.redirectMessage.includes('topic-b'));
    const posAssembled = await ctx.systemPrompt.assemble({});
    const posText = assembledText(posAssembled);
    assert.ok(posText.includes('Current topic: topic-b'));
    assert.ok(posText.includes('Guide the conversation naturally'));
    await safeClear(ctx, positiveId);
    const negConfig = await callTool(ctx, assert, { action: 'configure', sessionId: negativeId, currentTopic: 'topic-a', topicList: ['topic-a', 'topic-b', 'topic-c'], sessionTurn: 4, topicTurns: 4 });
    assert.equal(negConfig.accepted, true);
    const negSignal = await callTool(ctx, assert, { action: 'signal', sessionId: negativeId, resolution: false, selectedTopic: 'topic-b' });
    assert.equal(negSignal.accepted, true);
    assert.equal(negSignal.topicChanged, false);
    assert.equal(negSignal.reason, 'topic-unresolved');
    assert.equal(negSignal.state.currentTopic, 'topic-a');
    assert.equal(negSignal.redirectMessage, null);
    const negAssembled = await ctx.systemPrompt.assemble({});
    const negText = assembledText(negAssembled);
    assert.ok(negText.includes('Current topic: topic-a'));
    assert.ok(!negText.includes('topic-b'));
    assert.ok(!negText.includes('Guide the conversation naturally'));
  } finally {
    await safeClear(ctx, positiveId);
    await safeClear(ctx, negativeId);
  }
}