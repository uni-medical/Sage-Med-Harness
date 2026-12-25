function readArguments(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function errorTextOf(item) {
  if (typeof item?.error === 'string') return item.error;
  if (typeof item?.error?.message === 'string') return item.error.message;
  if (typeof item?.error?.reason === 'string') return item.error.reason;
  if (typeof item?.value?.reason === 'string') return item.value.reason;
  return '';
}

function asToolResult(hit) {
  return hit?.result;
}

function assertBlockedNoMask(item, expectedReason) {
  const byGuard = item?.isError === true;
  const byBusiness = item?.isError === false && item?.value?.blocked === true;
  if (!byGuard && !byBusiness) {
    throw new Error('expected blocked result, got ' + JSON.stringify(item));
  }
  const producedMask =
    item?.value?.maskEventGenerated === true ||
    item?.value?.generatedEvent !== undefined ||
    item?.value?.token === '[SEG]';
  if (producedMask) {
    throw new Error('blocked result must not contain a mask event');
  }
  if (byGuard) {
    const text = errorTextOf(item);
    if (!text.includes(expectedReason)) {
      throw new Error('block reason did not match: ' + text);
    }
  } else {
    if (item.value.allowed !== false) throw new Error('expected allowed=false');
    if (item.value.gateSignal !== 'block') throw new Error('expected gateSignal=block');
    if (item.value.status !== 'blocked') throw new Error('expected status=blocked');
    if (item.value.maskEventGenerated !== false) throw new Error('expected maskEventGenerated=false');
    if (item.value.reason !== expectedReason) throw new Error('expected reason=' + expectedReason);
  }
}

export async function runtimeCheck(ctx, assert, { role }) {
  const MASK_REQUEST_TOOL = 'fqmb-mask-request';
  const SET_BLOCK_TOOL = 'fqmb-set-block';

  const run = async (toolName, args, extra = {}) => {
    const callId = 'fqmb-' + globalThis.crypto.randomUUID();
    const call = {
      type: 'tool-call',
      id: callId,
      name: toolName,
      arguments: typeof args === 'string' ? args : JSON.stringify(args)
    };
    const batch = await ctx.tools.execute({
      calls: [call],
      signal: new AbortController().signal,
      ...extra
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'missing tool result for ' + toolName);
    return asToolResult(hit);
  };

  if (role === 'permissions') {
    let restoreTo = true;
    let changedToggle = false;
    try {
      const defs = await ctx.tools.definitions();
      assert.ok(Array.isArray(defs), 'tool definitions must be an array');
      assert.ok(defs.some((d) => d && d.name === MASK_REQUEST_TOOL), 'mask tool definition missing');
      assert.ok(defs.some((d) => d && d.name === SET_BLOCK_TOOL), 'toggle tool definition missing');

      const enabled = await run(SET_BLOCK_TOOL, { blockEnabled: true });
      assert.equal(enabled.isError, false, enabled.error?.message);
      assert.equal(enabled.value.blockEnabled, true);
      changedToggle = true;
      if (typeof enabled.value.previousBlockEnabled === 'boolean') {
        restoreTo = enabled.value.previousBlockEnabled;
      }

      const uid = globalThis.crypto.randomUUID();

      const blockedFalse = await run(MASK_REQUEST_TOOL, {
        queryId: 'fqmb-' + uid + '-false-seg',
        verificationResult: 'false',
        requestKind: 'seg-token'
      });
      assertBlockedNoMask(blockedFalse, 'fqmb-false-query-mask-blocked');

      const blockedAbsent = await run(MASK_REQUEST_TOOL, {
        queryId: 'fqmb-' + uid + '-absent-decode',
        verificationResult: 'absent',
        requestKind: 'decode'
      });
      assertBlockedNoMask(blockedAbsent, 'fqmb-false-query-mask-blocked');

      const allowedPresentSeg = await run(MASK_REQUEST_TOOL, {
        queryId: 'fqmb-' + uid + '-present-seg',
        verificationResult: 'present',
        requestKind: 'seg-token'
      });
      assert.equal(allowedPresentSeg.isError, false, allowedPresentSeg.error?.message);
      assert.equal(allowedPresentSeg.value.allowed, true);
      assert.equal(allowedPresentSeg.value.blocked, false);
      assert.equal(allowedPresentSeg.value.gateSignal, 'allow');
      assert.equal(allowedPresentSeg.value.status, 'allowed');
      assert.equal(allowedPresentSeg.value.maskEventGenerated, true);
      assert.equal(allowedPresentSeg.value.generatedEvent?.type, 'seg-token');
      assert.equal(allowedPresentSeg.value.generatedEvent?.token, '[SEG]');
      assert.equal(allowedPresentSeg.value.generatedEvent?.queryId, 'fqmb-' + uid + '-present-seg');

      const allowedPresentDecode = await run(MASK_REQUEST_TOOL, {
        queryId: 'fqmb-' + uid + '-present-decode',
        verificationResult: 'present',
        requestKind: 'decode'
      });
      assert.equal(allowedPresentDecode.isError, false, allowedPresentDecode.error?.message);
      assert.equal(allowedPresentDecode.value.allowed, true);
      assert.equal(allowedPresentDecode.value.blocked, false);
      assert.equal(allowedPresentDecode.value.gateSignal, 'allow');
      assert.equal(allowedPresentDecode.value.status, 'allowed');
      assert.equal(allowedPresentDecode.value.maskEventGenerated, true);
      assert.equal(allowedPresentDecode.value.generatedEvent?.type, 'mask-decode');
      assert.equal(allowedPresentDecode.value.generatedEvent?.queryId, 'fqmb-' + uid + '-present-decode');

      const disabled = await run(SET_BLOCK_TOOL, { blockEnabled: false });
      assert.equal(disabled.isError, false, disabled.error?.message);
      assert.equal(disabled.value.blockEnabled, false);
      assert.equal(disabled.value.previousBlockEnabled, true);

      const allowedDisabledFalse = await run(MASK_REQUEST_TOOL, {
        queryId: 'fqmb-' + uid + '-false-disabled-seg',
        verificationResult: 'false',
        requestKind: 'seg-token'
      });
      assert.equal(allowedDisabledFalse.isError, false, allowedDisabledFalse.error?.message);
      assert.equal(allowedDisabledFalse.value.allowed, true);
      assert.equal(allowedDisabledFalse.value.blocked, false);
      assert.equal(allowedDisabledFalse.value.gateSignal, 'allow');
      assert.equal(allowedDisabledFalse.value.status, 'allowed');
      assert.equal(allowedDisabledFalse.value.maskEventGenerated, true);
      assert.equal(allowedDisabledFalse.value.generatedEvent?.type, 'seg-token');
      assert.equal(allowedDisabledFalse.value.generatedEvent?.token, '[SEG]');

      const allowedDisabledAbsent = await run(MASK_REQUEST_TOOL, {
        queryId: 'fqmb-' + uid + '-absent-disabled-decode',
        verificationResult: 'absent',
        requestKind: 'decode'
      });
      assert.equal(allowedDisabledAbsent.isError, false, allowedDisabledAbsent.error?.message);
      assert.equal(allowedDisabledAbsent.value.allowed, true);
      assert.equal(allowedDisabledAbsent.value.blocked, false);
      assert.equal(allowedDisabledAbsent.value.gateSignal, 'allow');
      assert.equal(allowedDisabledAbsent.value.status, 'allowed');
      assert.equal(allowedDisabledAbsent.value.maskEventGenerated, true);
      assert.equal(allowedDisabledAbsent.value.generatedEvent?.type, 'mask-decode');

      const reenabled = await run(SET_BLOCK_TOOL, { blockEnabled: true });
      assert.equal(reenabled.isError, false, reenabled.error?.message);
      assert.equal(reenabled.value.blockEnabled, true);
      assert.equal(reenabled.value.previousBlockEnabled, false);

      const blockedFalseAgain = await run(MASK_REQUEST_TOOL, {
        queryId: 'fqmb-' + uid + '-false-reenabled-decode',
        verificationResult: 'false',
        requestKind: 'decode'
      });
      assertBlockedNoMask(blockedFalseAgain, 'fqmb-false-query-mask-blocked');

      const badResult = await run(MASK_REQUEST_TOOL, {
        queryId: 'fqmb-' + uid + '-invalid-result',
        verificationResult: 'ambiguous',
        requestKind: 'seg-token'
      });
      assert.equal(badResult.isError, true, 'invalid verificationResult must be rejected');
      assert.ok(errorTextOf(badResult).includes('fqmb-invalid-verification-result'));

      const badKind = await run(MASK_REQUEST_TOOL, {
        queryId: 'fqmb-' + uid + '-invalid-kind',
        verificationResult: 'present',
        requestKind: 'other'
      });
      assert.equal(badKind.isError, true, 'invalid requestKind must be rejected');
      assert.ok(errorTextOf(badKind).includes('fqmb-invalid-request-kind'));

      const badToggle = await run(SET_BLOCK_TOOL, { blockEnabled: 'yes' });
      assert.equal(badToggle.isError, true, 'non-boolean blockEnabled must be rejected');

      const missingToggle = await run(SET_BLOCK_TOOL, {});
      assert.equal(missingToggle.isError, true, 'missing blockEnabled must be rejected');
    } finally {
      if (changedToggle) {
        try {
          await run(SET_BLOCK_TOOL, { blockEnabled: restoreTo });
        } catch {
          // restore is best effort; do not mask the primary failure
        }
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch {
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch {
      return raw;
    }
  }
  return raw;
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  const MASK_REQUEST_TOOL = 'fqmb-mask-request';
  const SET_BLOCK_TOOL = 'fqmb-set-block';

  const callTool = async (toolName, args) => {
    const callId = 'fqmb-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(args)
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'missing runtime result for ' + toolName);
    return asToolResult(hit);
  };

  if (role === 'permissions') {
    let restoreTo = true;
    let overrideToggle = false;
    try {
      const initialSet = await callTool(SET_BLOCK_TOOL, { blockEnabled: true });
      assert.equal(initialSet.isError, false, initialSet.error?.message);
      assert.equal(initialSet.value.blockEnabled, true);
      overrideToggle = true;
      if (typeof initialSet.value.previousBlockEnabled === 'boolean') {
        restoreTo = initialSet.value.previousBlockEnabled;
      }

      const uid = globalThis.crypto.randomUUID();
      const falseQueryId = 'fqmb-' + uid + '-false-seg';

      const blockedResult = await runTask({
        prompt: 'Run the controlled mask request gate check with a false verification result for kind seg-token.',
        responses: [
          {
            tool: MASK_REQUEST_TOOL,
            arguments: {
              queryId: falseQueryId,
              verificationResult: 'false',
              requestKind: 'seg-token'
            }
          },
          'Completed the false query gated request.'
        ]
      });

      assert.ok(blockedResult.requests.length >= 2, 'expected at least model request and completion request');
      const blockedCall = blockedResult.events.find(e => e.type === 'tool/call' && e.data.name === MASK_REQUEST_TOOL);
      assert.ok(blockedCall?.data?.callId, 'tool call event missing');
      const blockedArgs = JSON.parse(blockedCall.data.arguments);
      assert.equal(blockedArgs.queryId, falseQueryId);
      assert.equal(blockedArgs.verificationResult, 'false');
      assert.equal(blockedArgs.requestKind, 'seg-token');

      const blockedMessage = blockedResult.events.find(
        e => e.type === 'tool/result' && e.data.message?.toolCallId === blockedCall.data.callId
      )?.data?.message;
      assert.ok(blockedMessage, 'tool result event missing for blocked call');
      const blockedPayload = unwrap(blockedMessage.content);
      assert.equal(blockedMessage.isError, true);
      if (blockedPayload && typeof blockedPayload === 'object') {
        assert.notEqual(blockedPayload.maskEventGenerated, true, 'blocked call must not generate a mask event');
        assert.equal(blockedPayload.generatedEvent, undefined, 'blocked call must not contain generatedEvent');
      }

      const presentQueryId = 'fqmb-' + uid + '-present-decode';
      const allowedResult = await runTask({
        prompt: 'Run the controlled mask request gate check with a present verification result for kind decode.',
        responses: [
          {
            tool: MASK_REQUEST_TOOL,
            arguments: {
              queryId: presentQueryId,
              verificationResult: 'present',
              requestKind: 'decode'
            }
          },
          'Completed the present query allowed request.'
        ]
      });

      assert.ok(allowedResult.requests.length >= 2, 'expected at least model request and completion request');
      const allowedCall = allowedResult.events.find(e => e.type === 'tool/call' && e.data.name === MASK_REQUEST_TOOL);
      assert.ok(allowedCall?.data?.callId, 'allowed tool call event missing');
      const allowedArgs = JSON.parse(allowedCall.data.arguments);
      assert.equal(allowedArgs.queryId, presentQueryId);
      assert.equal(allowedArgs.verificationResult, 'present');
      assert.equal(allowedArgs.requestKind, 'decode');

      const allowedMessage = allowedResult.events.find(
        e => e.type === 'tool/result' && e.data.message?.toolCallId === allowedCall.data.callId
      )?.data?.message;
      assert.ok(allowedMessage, 'tool result event missing for allowed call');
      assert.notEqual(allowedMessage.isError, true, 'present query must not be rejected');
      const allowedPayload = unwrap(allowedMessage.content);
      assert.equal(allowedPayload.allowed, true);
      assert.equal(allowedPayload.blocked, false);
      assert.equal(allowedPayload.gateSignal, 'allow');
      assert.equal(allowedPayload.status, 'allowed');
      assert.equal(allowedPayload.maskEventGenerated, true);
      assert.equal(allowedPayload.generatedEvent?.type, 'mask-decode');
      assert.equal(allowedPayload.generatedEvent?.queryId, presentQueryId);

      const disabled = await callTool(SET_BLOCK_TOOL, { blockEnabled: false });
      assert.equal(disabled.isError, false, disabled.error?.message);
      assert.equal(disabled.value.blockEnabled, false);
      assert.equal(disabled.value.previousBlockEnabled, true);

      const disabledFalseQueryId = 'fqmb-' + uid + '-false-disabled-seg';
      const disabledResult = await runTask({
        prompt: 'Run the controlled mask request gate check with blocking disabled and a false verification result.',
        responses: [
          {
            tool: MASK_REQUEST_TOOL,
            arguments: {
              queryId: disabledFalseQueryId,
              verificationResult: 'false',
              requestKind: 'seg-token'
            }
          },
          'Completed the disabled gate request.'
        ]
      });

      assert.ok(disabledResult.requests.length >= 2, 'expected at least model request and completion request');
      const disabledCall = disabledResult.events.find(e => e.type === 'tool/call' && e.data.name === MASK_REQUEST_TOOL);
      assert.ok(disabledCall?.data?.callId, 'disabled tool call event missing');
      const disabledArgs = JSON.parse(disabledCall.data.arguments);
      assert.equal(disabledArgs.queryId, disabledFalseQueryId);
      assert.equal(disabledArgs.verificationResult, 'false');
      assert.equal(disabledArgs.requestKind, 'seg-token');

      const disabledMessage = disabledResult.events.find(
        e => e.type === 'tool/result' && e.data.message?.toolCallId === disabledCall.data.callId
      )?.data?.message;
      assert.ok(disabledMessage, 'tool result event missing for disabled call');
      assert.notEqual(disabledMessage.isError, true, 'disabled gate must allow false query');
      const disabledPayload = unwrap(disabledMessage.content);
      assert.equal(disabledPayload.allowed, true);
      assert.equal(disabledPayload.blocked, false);
      assert.equal(disabledPayload.gateSignal, 'allow');
      assert.equal(disabledPayload.status, 'allowed');
      assert.equal(disabledPayload.maskEventGenerated, true);
      assert.equal(disabledPayload.generatedEvent?.type, 'seg-token');
      assert.equal(disabledPayload.generatedEvent?.token, '[SEG]');
      assert.equal(disabledPayload.generatedEvent?.queryId, disabledFalseQueryId);
    } finally {
      if (overrideToggle) {
        try {
          await callTool(SET_BLOCK_TOOL, { blockEnabled: restoreTo });
        } catch {
          // restore is best effort; do not mask the primary failure
        }
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
