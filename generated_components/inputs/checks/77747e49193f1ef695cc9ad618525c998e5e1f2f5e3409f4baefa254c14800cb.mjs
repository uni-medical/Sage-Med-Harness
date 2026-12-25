export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'permissions') {
    assert.ok(ctx && ctx.tools && typeof ctx.tools.execute === 'function', 'ctx.tools.execute must be available');

    const signal = new AbortController().signal;
    const uuid = globalThis.crypto.randomUUID();
    const sessionId = 'rc-main-' + uuid;
    const otherSessionId = 'rc-other-' + uuid;
    const nativeAction = 'rc-native-' + uuid;
    const advancedAction = 'rc-advanced-' + uuid;
    const unknownAction = 'rc-unknown-' + uuid;

    const call = async (name, args) => {
      const callId = 'rc-call-' + globalThis.crypto.randomUUID();
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
        signal
      });
      assert.ok(batch && Array.isArray(batch.results), 'tool batch must contain results');
      const hit = batch.results.find(r => r.callId === callId);
      assert.ok(hit, 'result must exist for ' + name);
      return hit.result;
    };

    const textOf = item => {
      if (item && item.isError === true) {
        const err = item.error;
        if (err && typeof err.message === 'string') return err.message;
        if (typeof err === 'string') return err;
        if (err) {
          try {
            const rendered = JSON.stringify(err);
            if (typeof rendered === 'string') return rendered;
          } catch (_error) {}
        }
      }
      if (item && item.value && typeof item.value === 'object') {
        if (typeof item.value.reason === 'string') return item.value.reason;
        if (typeof item.value.error === 'string') return item.value.error;
        try {
          const rendered = JSON.stringify(item.value);
          if (typeof rendered === 'string') return rendered;
        } catch (_error) {}
      }
      return '';
    };

    const expectDenied = (item, reason, label) => {
      assert.ok(item && typeof item === 'object', label + ': missing tool result');
      const isError = item.isError === true;
      const businessRefused = item.isError === false && item.value && typeof item.value === 'object'
        && (item.value.admitted === false || item.value.ok === false
          || typeof item.value.reason === 'string' || typeof item.value.error === 'string');
      assert.ok(isError || businessRefused, label + ': expected guard rejection');
      if (item.value && typeof item.value === 'object') {
        assert.notEqual(item.value.admitted, true, label + ': gated call must not be admitted');
      }
      const text = textOf(item);
      assert.ok(text.includes(reason), label + ': expected reason ' + reason + ', got ' + text);
    };

    try {
      let r = await call('trackActionSpaceGate.defineAction', {
        sessionId, name: nativeAction, kind: 'viewer-native'
      });
      assert.equal(r.isError, false, r.error && r.error.message ? r.error.message : 'define native failed');
      assert.equal(r.value.ok, true, 'define native ok');

      r = await call('trackActionSpaceGate.defineAction', {
        sessionId, name: advancedAction, kind: 'advanced'
      });
      assert.equal(r.isError, false, r.error && r.error.message ? r.error.message : 'define advanced failed');
      assert.equal(r.value.ok, true, 'define advanced ok');

      let list = await call('trackActionSpaceGate.listAllowedActions', { sessionId });
      assert.equal(list.isError, false, list.error && list.error.message ? list.error.message : 'list without track failed');
      assert.equal(list.value.track, null, 'unknown track should be null');
      assert.equal(list.value.trackKnown, false, 'trackKnown should be false before setTrack');
      assert.equal(JSON.stringify(list.value.allowedActions), JSON.stringify([]), 'no allowed actions before track');

      let denied = await call('trackActionSpaceGate.callAction', { sessionId, action: nativeAction });
      expectDenied(denied, 'track-not-configured', 'unconfigured native call');

      let setViewer = await call('trackActionSpaceGate.setTrack', { sessionId, track: 'viewer-native' });
      assert.equal(setViewer.isError, false, setViewer.error && setViewer.error.message ? setViewer.error.message : 'set viewer track failed');
      assert.equal(setViewer.value.ok, true, 'set viewer track ok');
      assert.equal(JSON.stringify(setViewer.value.allowedActions), JSON.stringify([nativeAction]), 'viewer setTrack allowed list');

      list = await call('trackActionSpaceGate.listAllowedActions', { sessionId });
      assert.equal(list.isError, false, list.error && list.error.message ? list.error.message : 'list viewer failed');
      assert.equal(list.value.track, 'viewer-native', 'list viewer track');
      assert.equal(list.value.trackKnown, true, 'list viewer track known');
      assert.equal(JSON.stringify(list.value.allowedActions), JSON.stringify([nativeAction]), 'viewer allowed list excludes advanced');
      assert.equal(list.value.allowedActions.includes(advancedAction), false, 'viewer allowed list must exclude advanced');

      const conflict = await call('trackActionSpaceGate.defineAction', {
        sessionId, name: nativeAction, kind: 'advanced'
      });
      assert.equal(conflict.isError, false, conflict.error && conflict.error.message ? conflict.error.message : 'conflict define call failed');
      assert.equal(conflict.value.ok, false, 'kind conflict should be rejected');
      assert.equal(conflict.value.error, 'action-kind-conflict', 'kind conflict reason');

      const blankDefine = await call('trackActionSpaceGate.defineAction', {
        sessionId, name: '   ', kind: 'viewer-native'
      });
      assert.equal(blankDefine.isError, false, blankDefine.error && blankDefine.error.message ? blankDefine.error.message : 'blank define call failed');
      assert.equal(blankDefine.value.ok, false, 'blank name should be rejected');
      assert.equal(blankDefine.value.error, 'invalid-action-name', 'blank define reason');

      list = await call('trackActionSpaceGate.listAllowedActions', { sessionId });
      assert.equal(JSON.stringify(list.value.allowedActions), JSON.stringify([nativeAction]), 'invalid definitions must not alter allowed list');

      denied = await call('trackActionSpaceGate.callAction', { sessionId, action: advancedAction });
      expectDenied(denied, 'advanced-operation-excluded-in-viewer-native', 'viewer advanced call');

      const allowedNative = await call('trackActionSpaceGate.callAction', { sessionId, action: nativeAction });
      assert.equal(allowedNative.isError, false, allowedNative.error && allowedNative.error.message ? allowedNative.error.message : 'native call failed');
      assert.equal(allowedNative.value.admitted, true, 'native call admitted');
      assert.equal(allowedNative.value.action, nativeAction, 'native call action');
      assert.equal(allowedNative.value.track, 'viewer-native', 'native call track');
      assert.equal(allowedNative.value.kind, 'viewer-native', 'native call kind');

      denied = await call('trackActionSpaceGate.callAction', { sessionId, action: unknownAction });
      expectDenied(denied, 'action-not-defined', 'viewer unknown call');

      denied = await call('trackActionSpaceGate.callAction', { sessionId, action: '   ' });
      expectDenied(denied, 'invalid-action-name', 'blank call action');

      const setMain = await call('trackActionSpaceGate.setTrack', { sessionId, track: 'main-systems' });
      assert.equal(setMain.isError, false, setMain.error && setMain.error.message ? setMain.error.message : 'set main track failed');
      assert.equal(setMain.value.ok, true, 'set main track ok');
      const expectedMain = [nativeAction, advancedAction].slice().sort();
      assert.equal(JSON.stringify(setMain.value.allowedActions), JSON.stringify(expectedMain), 'main setTrack allowed list');

      list = await call('trackActionSpaceGate.listAllowedActions', { sessionId });
      assert.equal(list.isError, false, list.error && list.error.message ? list.error.message : 'list main failed');
      assert.equal(list.value.track, 'main-systems', 'list main track');
      assert.equal(list.value.trackKnown, true, 'list main track known');
      assert.equal(JSON.stringify(list.value.allowedActions), JSON.stringify(expectedMain), 'main allowed list includes defined advanced');

      const allowedAdvanced = await call('trackActionSpaceGate.callAction', { sessionId, action: advancedAction });
      assert.equal(allowedAdvanced.isError, false, allowedAdvanced.error && allowedAdvanced.error.message ? allowedAdvanced.error.message : 'advanced call failed');
      assert.equal(allowedAdvanced.value.admitted, true, 'advanced call admitted');
      assert.equal(allowedAdvanced.value.action, advancedAction, 'advanced call action');
      assert.equal(allowedAdvanced.value.track, 'main-systems', 'advanced call track');
      assert.equal(allowedAdvanced.value.kind, 'advanced', 'advanced call kind');

      denied = await call('trackActionSpaceGate.callAction', { sessionId, action: unknownAction });
      expectDenied(denied, 'action-not-defined', 'main unknown call');

      const setViewerAgain = await call('trackActionSpaceGate.setTrack', { sessionId, track: 'viewer-native' });
      assert.equal(setViewerAgain.isError, false, setViewerAgain.error && setViewerAgain.error.message ? setViewerAgain.error.message : 'switch back viewer failed');
      assert.equal(setViewerAgain.value.ok, true, 'switch back viewer ok');
      assert.equal(JSON.stringify(setViewerAgain.value.allowedActions), JSON.stringify([nativeAction]), 'switch back excludes advanced');

      denied = await call('trackActionSpaceGate.callAction', { sessionId, action: advancedAction });
      expectDenied(denied, 'advanced-operation-excluded-in-viewer-native', 'switch back advanced call');

      const otherSetMain = await call('trackActionSpaceGate.setTrack', { sessionId: otherSessionId, track: 'main-systems' });
      assert.equal(otherSetMain.isError, false, otherSetMain.error && otherSetMain.error.message ? otherSetMain.error.message : 'other set main failed');
      assert.equal(otherSetMain.value.ok, true, 'other set main ok');

      const otherDefine = await call('trackActionSpaceGate.defineAction', {
        sessionId: otherSessionId, name: advancedAction, kind: 'advanced'
      });
      assert.equal(otherDefine.isError, false, otherDefine.error && otherDefine.error.message ? otherDefine.error.message : 'other define failed');
      assert.equal(otherDefine.value.ok, true, 'other define ok');

      const otherList = await call('trackActionSpaceGate.listAllowedActions', { sessionId: otherSessionId });
      assert.equal(otherList.isError, false, otherList.error && otherList.error.message ? otherList.error.message : 'other list failed');
      assert.equal(otherList.value.track, 'main-systems', 'other list track');
      assert.equal(JSON.stringify(otherList.value.allowedActions), JSON.stringify([advancedAction]), 'other list isolated to own definitions');

      denied = await call('trackActionSpaceGate.callAction', { sessionId: otherSessionId, action: nativeAction });
      expectDenied(denied, 'action-not-defined', 'other session native action isolation');

      const otherAllowed = await call('trackActionSpaceGate.callAction', { sessionId: otherSessionId, action: advancedAction });
      assert.equal(otherAllowed.isError, false, otherAllowed.error && otherAllowed.error.message ? otherAllowed.error.message : 'other advanced call failed');
      assert.equal(otherAllowed.value.admitted, true, 'other advanced call admitted');
      assert.equal(otherAllowed.value.track, 'main-systems', 'other advanced call track');

      list = await call('trackActionSpaceGate.listAllowedActions', { sessionId });
      assert.equal(JSON.stringify(list.value.allowedActions), JSON.stringify([nativeAction]), 'first session unaffected by other session');

      const cleared = await call('trackActionSpaceGate.clearSession', { sessionId });
      assert.equal(cleared.isError, false, cleared.error && cleared.error.message ? cleared.error.message : 'clear session failed');
      assert.equal(cleared.value.sessionId, sessionId, 'clear session id');

      list = await call('trackActionSpaceGate.listAllowedActions', { sessionId });
      assert.equal(list.isError, false, list.error && list.error.message ? list.error.message : 'list after clear failed');
      assert.equal(list.value.trackKnown, false, 'cleared session track unknown');
      assert.equal(JSON.stringify(list.value.allowedActions), JSON.stringify([]), 'cleared session allowed list empty');

      denied = await call('trackActionSpaceGate.callAction', { sessionId, action: nativeAction });
      expectDenied(denied, 'track-not-configured', 'cleared session call');
    } finally {
      for (const id of [sessionId, otherSessionId]) {
        try {
          await call('trackActionSpaceGate.clearSession', { sessionId: id });
        } catch (_error) {}
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'permissions') {
    assert.ok(ctx && ctx.tools && typeof ctx.tools.execute === 'function', 'ctx.tools.execute must be available');
    assert.ok(typeof runTask === 'function', 'runTask must be provided');

    const uuid = globalThis.crypto.randomUUID();
    const viewerAdvanced = 'it-viewer-advanced-' + uuid;
    const mainAdvanced = 'it-main-advanced-' + uuid;

    function decodePayload(raw) {
      if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
        try { return JSON.parse(raw[0].text); } catch (_error) { return raw; }
      }
      if (typeof raw === 'string') {
        try { return JSON.parse(raw); } catch (_error) { return raw; }
      }
      if (raw && typeof raw.content === 'string') {
        try { return JSON.parse(raw.content); } catch (_error) { return raw; }
      }
      if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
        try { return JSON.parse(raw.content[0].text); } catch (_error) { return raw; }
      }
      return raw;
    }

    function messageText(message) {
      if (message && message.error) {
        if (typeof message.error.message === 'string') return message.error.message;
        try {
          const rendered = JSON.stringify(message.error);
          if (typeof rendered === 'string') return rendered;
        } catch (_error) {}
      }
      const raw = message ? message.content : null;
      if (typeof raw === 'string') return raw;
      if (Array.isArray(raw)) {
        return raw.map(part => typeof part === 'string'
          ? part
          : (part && typeof part.text === 'string' ? part.text : '')).join(' ');
      }
      if (raw && typeof raw === 'object') {
        try {
          const rendered = JSON.stringify(raw);
          if (typeof rendered === 'string') return rendered;
        } catch (_error) {}
      }
      return '';
    }

    function findToolResult(runResult, toolName, label) {
      const toolCall = runResult.events.find(e => e.type === 'tool/call' && e.data && e.data.name === toolName);
      assert.ok(toolCall && toolCall.data && toolCall.data.callId, label + ': missing tool/call for ' + toolName);
      const message = runResult.events.find(e =>
        e.type === 'tool/result' && e.data && e.data.message
        && e.data.message.toolCallId === toolCall.data.callId
      )?.data?.message;
      assert.ok(message, label + ': missing tool/result for ' + toolName);
      return { toolCall, message };
    }

    function expectToolSuccess(runResult, toolName, label) {
      const { message } = findToolResult(runResult, toolName, label);
      assert.notEqual(message.isError, true, label + ': unexpected tool error ' + messageText(message));
      const payload = decodePayload(message.content);
      assert.ok(payload && typeof payload === 'object', label + ': expected object payload');
      return payload;
    }

    function expectToolDenied(runResult, toolName, reason, label) {
      const { message } = findToolResult(runResult, toolName, label);
      const isError = message.isError === true;
      const payload = decodePayload(message.content);
      const bodyAdmitted = payload && typeof payload === 'object' ? payload.admitted === true : false;
      const rejected = isError || (payload && typeof payload === 'object'
        && (payload.admitted === false || payload.ok === false
          || typeof payload.reason === 'string' || typeof payload.error === 'string'));
      const text = messageText(message);
      const payloadReason = payload && typeof payload === 'object' && typeof payload.reason === 'string'
        ? payload.reason
        : '';
      assert.ok(rejected, label + ': expected guard rejection');
      assert.notEqual(bodyAdmitted, true, label + ': gated call must not be admitted');
      assert.ok(text.includes(reason) || payloadReason.includes(reason),
        label + ': expected reason ' + reason + ', got ' + text + ' / ' + payloadReason);
      return payload;
    }

    const viewerResult = await runTask({
      prompt: 'Run synthetic viewer-native track verification with the track action space gate.',
      responses: [
        { tool: 'trackActionSpaceGate.setTrack', arguments: { track: 'viewer-native' } },
        { tool: 'trackActionSpaceGate.defineAction', arguments: { name: viewerAdvanced, kind: 'advanced' } },
        { tool: 'trackActionSpaceGate.listAllowedActions', arguments: {} },
        { tool: 'trackActionSpaceGate.callAction', arguments: { action: viewerAdvanced } },
        'viewer-native verification complete'
      ]
    });
    assert.ok(viewerResult && Array.isArray(viewerResult.requests), 'viewer run must return requests');
    assert.ok(Array.isArray(viewerResult.events), 'viewer run must return events');
    assert.ok(viewerResult.requests.length >= 2, 'viewer run must produce at least two requests');

    const viewerSet = expectToolSuccess(viewerResult, 'trackActionSpaceGate.setTrack', 'viewer setTrack');
    assert.equal(viewerSet.ok, true, 'viewer setTrack ok');
    assert.equal(viewerSet.track, 'viewer-native', 'viewer setTrack track');

    const viewerDef = expectToolSuccess(viewerResult, 'trackActionSpaceGate.defineAction', 'viewer defineAction');
    assert.equal(viewerDef.ok, true, 'viewer defineAction ok');

    const viewerList = expectToolSuccess(viewerResult, 'trackActionSpaceGate.listAllowedActions', 'viewer listAllowedActions');
    assert.equal(viewerList.track, 'viewer-native', 'viewer list track');
    assert.equal(viewerList.trackKnown, true, 'viewer list track known');
    assert.equal(viewerList.allowedActions.includes(viewerAdvanced), false, 'viewer list excludes defined advanced');
    assert.equal(JSON.stringify(viewerList.allowedActions), JSON.stringify([]), 'viewer list empty without native actions');

    expectToolDenied(viewerResult, 'trackActionSpaceGate.callAction',
      'advanced-operation-excluded-in-viewer-native', 'viewer callAction');

    const mainResult = await runTask({
      prompt: 'Run synthetic main-systems track verification with the track action space gate.',
      responses: [
        { tool: 'trackActionSpaceGate.setTrack', arguments: { track: 'main-systems' } },
        { tool: 'trackActionSpaceGate.defineAction', arguments: { name: mainAdvanced, kind: 'advanced' } },
        { tool: 'trackActionSpaceGate.listAllowedActions', arguments: {} },
        { tool: 'trackActionSpaceGate.callAction', arguments: { action: mainAdvanced } },
        'main-systems verification complete'
      ]
    });
    assert.ok(mainResult && Array.isArray(mainResult.requests), 'main run must return requests');
    assert.ok(Array.isArray(mainResult.events), 'main run must return events');
    assert.ok(mainResult.requests.length >= 2, 'main run must produce at least two requests');

    const mainSet = expectToolSuccess(mainResult, 'trackActionSpaceGate.setTrack', 'main setTrack');
    assert.equal(mainSet.ok, true, 'main setTrack ok');
    assert.equal(mainSet.track, 'main-systems', 'main setTrack track');

    const mainDef = expectToolSuccess(mainResult, 'trackActionSpaceGate.defineAction', 'main defineAction');
    assert.equal(mainDef.ok, true, 'main defineAction ok');

    const mainList = expectToolSuccess(mainResult, 'trackActionSpaceGate.listAllowedActions', 'main listAllowedActions');
    assert.equal(mainList.track, 'main-systems', 'main list track');
    assert.equal(mainList.trackKnown, true, 'main list track known');
    assert.equal(mainList.allowedActions.includes(mainAdvanced), true, 'main list includes defined advanced');
    assert.equal(JSON.stringify(mainList.allowedActions), JSON.stringify([mainAdvanced]), 'main list contains only defined action');

    const mainCall = expectToolSuccess(mainResult, 'trackActionSpaceGate.callAction', 'main callAction');
    assert.equal(mainCall.admitted, true, 'main call admitted');
    assert.equal(mainCall.action, mainAdvanced, 'main call action');
    assert.equal(mainCall.track, 'main-systems', 'main call track');
    assert.equal(mainCall.kind, 'advanced', 'main call kind');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
