// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { PROMPT_TOOL, parsePromptInput, sessionKeyFromExec, createPromptWorkspace, getPromptHistory, evaluatePrompt, submitPromptToWorkspace, guardPromptToolCall } from './index.mjs';

test('positive', () => {
  const workspace = createPromptWorkspace();
  const session = 'positive-session';
  const firstScribble = submitPromptToWorkspace(workspace, session, { type: 'scribble', objectId: 'object-1', points: [[1, 2, 3]] });
  assert.equal(firstScribble.status, 'preview');
  assert.equal(firstScribble.forwarded, false);
  assert.equal(firstScribble.previewed, true);
  assert.equal(firstScribble.zoomedView.zoomed, true);
  assert.equal(getPromptHistory(workspace, session, 'object-1').length, 1);
  const secondScribble = submitPromptToWorkspace(workspace, session, { type: 'scribble', objectId: 'object-1', points: [[4, 5, 6]] });
  assert.equal(secondScribble.status, 'forwarded');
  assert.equal(secondScribble.forwarded, true);
  assert.equal(secondScribble.previewed, false);
  const blocked = guardPromptToolCall({ name: PROMPT_TOOL, arguments: { type: 'box', objectId: 'object-1' }, agent: { session: { id: session } } }, workspace, { enabled: true });
  assert.equal(typeof blocked, 'string');
  assert.ok(blocked.includes('first prompt'));
  const rejected = submitPromptToWorkspace(workspace, session, { type: 'box', objectId: 'object-1' });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.forwarded, false);
  assert.equal(getPromptHistory(workspace, session, 'object-1').length, 2);
  const firstBox = submitPromptToWorkspace(workspace, session, { type: 'box', objectId: 'object-2', points: [[9, 8, 7]] });
  assert.equal(firstBox.status, 'preview');
  assert.equal(firstBox.previewed, true);
  assert.equal(firstBox.forwarded, false);
  const blockedAfterFirstBox = guardPromptToolCall({ name: PROMPT_TOOL, arguments: { type: 'box', objectId: 'object-2' }, agent: { session: { id: session } } }, workspace, { enabled: true });
  assert.equal(typeof blockedAfterFirstBox, 'string');
});

test('negative', () => {
  const workspace = createPromptWorkspace();
  const policy = { enabled: false };
  const session = 'negative-session';
  const firstBox = submitPromptToWorkspace(workspace, session, { type: 'box', objectId: 'object-1', points: [[1, 1, 1]] }, policy);
  assert.equal(firstBox.status, 'forwarded');
  assert.equal(firstBox.forwarded, true);
  assert.equal(firstBox.previewed, false);
  const gate = guardPromptToolCall({ name: PROMPT_TOOL, arguments: { type: 'box', objectId: 'object-1' } }, workspace, policy);
  assert.equal(gate, undefined);
  const secondBox = submitPromptToWorkspace(workspace, session, { type: 'box', objectId: 'object-1' }, policy);
  assert.equal(secondBox.status, 'forwarded');
  const firstScribble = submitPromptToWorkspace(workspace, session, { type: 'scribble', objectId: 'object-1' }, policy);
  assert.equal(firstScribble.status, 'forwarded');
  assert.equal(firstScribble.previewed, false);
  const history = getPromptHistory(workspace, session, 'object-1');
  assert.equal(history.length, 3);
  assert.ok(history.every(entry => entry.forwarded === true));
});

test('first scribble is scoped to scribble prompts', () => {
  const workspace = createPromptWorkspace();
  const session = 'scope-session';
  const point = submitPromptToWorkspace(workspace, session, { type: 'point', objectId: 'object-1', points: [[2, 2, 2]] });
  assert.equal(point.status, 'forwarded');
  const firstScribble = submitPromptToWorkspace(workspace, session, { type: 'scribble', objectId: 'object-1', points: [[3, 3, 3]] });
  assert.equal(firstScribble.status, 'preview');
  assert.equal(firstScribble.previewed, true);
  const secondScribble = submitPromptToWorkspace(workspace, session, { type: 'scribble', objectId: 'object-1', points: [[4, 4, 4]] });
  assert.equal(secondScribble.status, 'forwarded');
  const blockedBox = guardPromptToolCall({ name: PROMPT_TOOL, arguments: { type: 'box', objectId: 'object-1' }, agent: { session: { id: session } } }, workspace, { enabled: true });
  assert.equal(typeof blockedBox, 'string');
});

test('evaluatePrompt uses only supplied history', () => {
  const history = [{ type: 'point', forwarded: true, previewed: false, points: [] }];
  const boxDecision = evaluatePrompt(history, { type: 'box', objectId: 'x', points: [] }, { enabled: true });
  assert.equal(boxDecision.action, 'rejected');
  const scribbleDecision = evaluatePrompt(history, { type: 'scribble', objectId: 'x', points: [] }, { enabled: true });
  assert.equal(scribbleDecision.action, 'preview');
  const pointDecision = evaluatePrompt(history, { type: 'point', objectId: 'x', points: [] }, { enabled: true });
  assert.equal(pointDecision.action, 'forwarded');
});

test('guard input validation and session isolation', () => {
  const workspace = createPromptWorkspace();
  assert.equal(guardPromptToolCall({ name: 'other-tool', arguments: { type: 'box', objectId: 'o' } }, workspace), undefined);
  assert.equal(typeof guardPromptToolCall({ name: PROMPT_TOOL, arguments: 'not-json' }, workspace), 'string');
  assert.equal(typeof guardPromptToolCall({ name: PROMPT_TOOL, arguments: { type: 'point' } }, workspace), 'string');
  assert.equal(parsePromptInput({ type: 'circle', objectId: 'o' }).ok, false);
  assert.equal(parsePromptInput({ type: 'point', objectId: '   ' }).ok, false);
  assert.equal(parsePromptInput({ type: 'point', objectId: 'o', points: 'bad' }).ok, false);
  assert.equal(parsePromptInput(JSON.stringify({ type: 'point', objectId: 'o' })).ok, true);
  assert.equal(sessionKeyFromExec({ agent: { session: { id: 'session-9' } } }), 'session-9');
  assert.equal(sessionKeyFromExec({}), '__prompt_no_session__');
  const first = guardPromptToolCall({ name: PROMPT_TOOL, arguments: { type: 'box', objectId: 'shared' }, agent: { session: { id: 'session-1' } } }, workspace, { enabled: true });
  assert.equal(first, undefined);
  submitPromptToWorkspace(workspace, 'session-1', { type: 'point', objectId: 'shared' });
  const blocked = guardPromptToolCall({ name: PROMPT_TOOL, arguments: { type: 'box', objectId: 'shared' }, agent: { session: { id: 'session-1' } } }, workspace, { enabled: true });
  assert.equal(typeof blocked, 'string');
  const other = guardPromptToolCall({ name: PROMPT_TOOL, arguments: { type: 'box', objectId: 'shared' }, agent: { session: { id: 'session-2' } } }, workspace, { enabled: true });
  assert.equal(other, undefined);
});

export async function runtimeCheck(ctx, assert) {
  const definitions = await ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tools.definitions must return an array');
  assert.ok(definitions.some(def => def.name === PROMPT_TOOL), 'prompt gate tool must be registered');
  const unique = globalThis.crypto.randomUUID();
  const objectA = 'rt-a-' + unique;
  const objectB = 'rt-b-' + unique;
  async function invoke(toolName, args, callId) {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find(item => item.callId === callId);
    assert.ok(hit, 'missing result for ' + callId);
    return hit.result;
  }
  function denialReason(item) {
    if (!item) return '';
    if (item.isError) {
      const error = item.error;
      if (typeof error === 'string') return error;
      if (error && typeof error.message === 'string') return error.message;
      return JSON.stringify(error);
    }
    const value = item.value;
    if (value && typeof value.reason === 'string') return value.reason;
    return '';
  }
  const firstScribble = await invoke(PROMPT_TOOL, { type: 'scribble', objectId: objectA, points: [[12, 34, 56]] }, unique + '-scribble-1');
  assert.equal(firstScribble.isError, false, firstScribble.error?.message);
  assert.equal(firstScribble.value.status, 'preview');
  assert.equal(firstScribble.value.forwarded, false);
  assert.equal(firstScribble.value.previewed, true);
  assert.equal(firstScribble.value.zoomedView.zoomed, true);
  const secondScribble = await invoke(PROMPT_TOOL, { type: 'scribble', objectId: objectA, points: [[13, 35, 57]] }, unique + '-scribble-2');
  assert.equal(secondScribble.isError, false, secondScribble.error?.message);
  assert.equal(secondScribble.value.status, 'forwarded');
  assert.equal(secondScribble.value.forwarded, true);
  const blockedBox = await invoke(PROMPT_TOOL, { type: 'box', objectId: objectA }, unique + '-box-blocked');
  const blockedText = denialReason(blockedBox);
  assert.ok(/first prompt/i.test(blockedText), 'second box must be rejected with the first-prompt reason, got: ' + blockedText);
  if (blockedBox.isError) {
    assert.equal(blockedBox.isError, true);
  } else {
    assert.equal(blockedBox.value.status, 'rejected');
    assert.equal(blockedBox.value.forwarded, false);
  }
  const pointAfterBlock = await invoke(PROMPT_TOOL, { type: 'point', objectId: objectA, points: [[1, 2, 3]] }, unique + '-point');
  assert.equal(pointAfterBlock.isError, false, pointAfterBlock.error?.message);
  assert.equal(pointAfterBlock.value.status, 'forwarded');
  const firstBox = await invoke(PROMPT_TOOL, { type: 'box', objectId: objectB, points: [[4, 5, 6]] }, unique + '-box-first');
  assert.equal(firstBox.isError, false, firstBox.error?.message);
  assert.equal(firstBox.value.status, 'preview');
  assert.equal(firstBox.value.forwarded, false);
  assert.equal(firstBox.value.previewed, true);
  const secondBox = await invoke(PROMPT_TOOL, { type: 'box', objectId: objectB }, unique + '-box-second');
  const secondBoxText = denialReason(secondBox);
  assert.ok(/first prompt/i.test(secondBoxText), 'box after first box must be rejected, got: ' + secondBoxText);
}