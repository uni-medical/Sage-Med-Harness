// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSessionState,
  setTrack,
  defineAction,
  getAllowedActions,
  getAllowedList,
  deciceActionCall,
  guardDecision
} from './index.mjs';

test('positive', () => {
  const state = createSessionState();
  assert.equal(defineAction(state, 'scroll', 'viewer-native').ok, true);
  assert.equal(defineAction(state, 'window', 'viewer-native').ok, true);
  assert.equal(defineAction(state, 'segment', 'advanced').ok, true);
  assert.equal(defineAction(state, '3d-vista', 'advanced').ok, true);
  const applied = setTrack(state, 'viewer-native');
  assert.equal(applied.ok, true);
  assert.equal(JSON.stringify(getAllowedActions(state)), JSON.stringify(['scroll', 'window']));
  assert.equal(guardDecision(state, 'segment'), 'advanced-operation-excluded-in-viewer-native');
  assert.equal(guardDecision(state, '3d-vista'), 'advanced-operation-excluded-in-viewer-native');
  assert.equal(guardDecision(state, 'scroll'), undefined);
  assert.equal(deciceActionCall(state, 'segment').allowed, false);
  assert.equal(deciceActionCall(state, 'window').allowed, true);
});

test('negative', () => {
  const state = createSessionState();
  assert.equal(defineAction(state, 'scroll', 'viewer-native').ok, true);
  assert.equal(defineAction(state, 'segment', 'advanced').ok, true);
  assert.equal(setTrack(state, 'main-systems').ok, true);
  assert.equal(JSON.stringify(getAllowedActions(state)), JSON.stringify(['scroll', 'segment']));
  assert.equal(guardDecision(state, 'segment'), undefined);
  assert.equal(deciceActionCall(state, 'segment').allowed, true);
});

test('undefined actions and unset tracks stay closed', () => {
  const state = createSessionState();
  assert.equal(defineAction(state, 'scroll', 'viewer-native').ok, true);
  assert.equal(defineAction(state, 'segment', 'advanced').ok, true);
  assert.equal(guardDecision(state, 'scroll'), 'track-not-configured');
  assert.equal(guardDecision(state, 'segment'), 'track-not-configured');
  setTrack(state, 'viewer-native');
  assert.equal(guardDecision(state, 'missing'), 'action-not-defined');
  setTrack(state, 'main-systems');
  assert.equal(guardDecision(state, 'missing'), 'action-not-defined');
  assert.equal(getAllowedActions(state).includes('missing'), false);
});

test('track switch and session isolation', () => {
  const first = createSessionState();
  const second = createSessionState();
  defineAction(first, 'scroll', 'viewer-native');
  defineAction(first, 'segment', 'advanced');
  defineAction(second, 'segment', 'advanced');
  setTrack(first, 'viewer-native');
  setTrack(second, 'main-systems');
  assert.equal(guardDecision(first, 'segment'), 'advanced-operation-excluded-in-viewer-native');
  assert.equal(guardDecision(second, 'segment'), undefined);
  assert.equal(guardDecision(second, 'scroll'), 'action-not-defined');
  setTrack(first, 'main-systems');
  assert.equal(guardDecision(first, 'segment'), undefined);
  assert.equal(getAllowedActions(first).includes('segment'), true);
  assert.equal(getAllowedActions(second).includes('scroll'), false);
});

test('invalid input does not change state', () => {
  const state = createSessionState();
  assert.equal(setTrack(state, 'track-x').ok, false);
  assert.equal(state.track, null);
  assert.equal(defineAction(state, 'scroll', 'viewer-native').ok, true);
  assert.equal(setTrack(state, 'viewer-native').ok, true);
  assert.equal(setTrack(state, 'bad').ok, false);
  assert.equal(state.track, 'viewer-native');
  assert.equal(defineAction(state, 'scroll', 'advanced').ok, false);
  assert.equal(JSON.stringify(getAllowedActions(state)), JSON.stringify(['scroll']));
  assert.equal(defineAction(state, '   ', 'advanced').ok, false);
  assert.equal(defineAction(state, 'x', 'specialized').ok, false);
  const list = getAllowedList(createSessionState());
  assert.equal(list.track, null);
  assert.equal(list.trackKnown, false);
  assert.equal(list.allowedActions.length, 0);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.tools && typeof ctx.tools.execute === 'function', 'ctx.tools.execute must be available');
  const signal = new AbortController().signal;
  const uuid = globalThis.crypto.randomUUID();
  const sessionId = 'rc-main-' + uuid;
  const otherSessionId = 'rc-other-' + uuid;
  const nativeAction = 'rc-native-' + uuid;
  const advancedAction = 'rc-advanced-' + uuid;
  const unknownAction = 'rc-unknown-' + uuid;

  const call = async (name, args) => {
    const id = 'rc-call-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }],
      signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch must contain results');
    const hit = batch.results.find(r => r.callId === id);
    assert.ok(hit, 'result must exist for ' + name);
    return hit.result;
  };

  const denyReason = item => item.isError === true
    ? (item.error && item.error.message ? item.error.message : '')
    : (item.value && typeof item.value.reason === 'string' ? item.value.reason : '');

  const expectGateDenial = (item, reason, label) => {
    const denied = item.isError === true || (item.value && item.value.admitted === false);
    assert.ok(denied, label + ': expected guard rejection');
    const text = denyReason(item);
    assert.ok(text.includes(reason), label + ': expected reason ' + reason + ', got ' + text);
  };

  try {
    const setViewer = await call('trackActionSpaceGate.setTrack', { sessionId, track: 'viewer-native' });
    assert.equal(setViewer.isError, false, setViewer.error ? setViewer.error.message : 'setTrack failed');
    assert.equal(setViewer.value.ok, true, 'setTrack ok');

    const defNative = await call('trackActionSpaceGate.defineAction', {
      sessionId, name: nativeAction, kind: 'viewer-native'
    });
    assert.equal(defNative.isError, false, defNative.error ? defNative.error.message : 'define native failed');
    assert.equal(defNative.value.ok, true, 'define native ok');

    const defAdvanced = await call('trackActionSpaceGate.defineAction', {
      sessionId, name: advancedAction, kind: 'advanced'
    });
    assert.equal(defAdvanced.isError, false, defAdvanced.error ? defAdvanced.error.message : 'define advanced failed');
    assert.equal(defAdvanced.value.ok, true, 'define advanced ok');

    const listViewer = await call('trackActionSpaceGate.listAllowedActions', { sessionId });
    assert.equal(listViewer.isError, false, listViewer.error ? listViewer.error.message : 'list view failed');
    assert.equal(listViewer.value.track, 'viewer-native');
    assert.equal(listViewer.value.allowedActions.includes(nativeAction), true);
    assert.equal(listViewer.value.allowedActions.includes(advancedAction), false);

    const blockedAdvanced = await call('trackActionSpaceGate.callAction', { sessionId, action: advancedAction });
    expectGateDenial(blockedAdvanced, 'advanced-operation-excluded-in-viewer-native', 'viewer-native advanced call');

    const allowedNative = await call('trackActionSpaceGate.callAction', { sessionId, action: nativeAction });
    assert.equal(allowedNative.isError, false, allowedNative.error ? allowedNative.error.message : 'native call failed');
    assert.equal(allowedNative.value.admitted, true);
    assert.equal(allowedNative.value.action, nativeAction);
    assert.equal(allowedNative.value.track, 'viewer-native');

    const setMain = await call('trackActionSpaceGate.setTrack', { sessionId, track: 'main-systems' });
    assert.equal(setMain.isError, false, setMain.error ? setMain.error.message : 'set main failed');
    assert.equal(setMain.value.ok, true);

    const listMain = await call('trackActionSpaceGate.listAllowedActions', { sessionId });
    assert.equal(listMain.isError, false, listMain.error ? listMain.error.message : 'list main failed');
    assert.equal(listMain.value.track, 'main-systems');
    assert.equal(listMain.value.allowedActions.includes(nativeAction), true);
    assert.equal(listMain.value.allowedActions.includes(advancedAction), true);

    const allowedAdvanced = await call('trackActionSpaceGate.callAction', { sessionId, action: advancedAction });
    assert.equal(allowedAdvanced.isError, false, allowedAdvanced.error ? allowedAdvanced.error.message : 'advanced call failed');
    assert.equal(allowedAdvanced.value.admitted, true);
    assert.equal(allowedAdvanced.value.action, advancedAction);
    assert.equal(allowedAdvanced.value.track, 'main-systems');

    const blockedUnknown = await call('trackActionSpaceGate.callAction', { sessionId, action: unknownAction });
    expectGateDenial(blockedUnknown, 'action-not-defined', 'undefined action call');

    const listOther = await call('trackActionSpaceGate.listAllowedActions', { sessionId: otherSessionId });
    assert.equal(listOther.isError, false, listOther.error ? listOther.error.message : 'list other failed');
    assert.equal(listOther.value.trackKnown, false);
    assert.equal(listOther.value.allowedActions.length, 0);

    const blockedOther = await call('trackActionSpaceGate.callAction', { sessionId: otherSessionId, action: nativeAction });
    expectGateDenial(blockedOther, 'track-not-configured', 'other session call');
  } finally {
    for (const id of [sessionId, otherSessionId]) {
      try {
        await call('trackActionSpaceGate.clearSession', { sessionId: id });
      } catch (_error) {}
    }
  }
}
