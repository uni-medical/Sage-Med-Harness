// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { MASK_REQUEST_TOOL, SET_BLOCK_TOOL, apply, gateDecision, inject, name } from './index.mjs';

test('positive', () => {
  const falseResult = gateDecision({ requestKind: 'seg-token', verificationResult: 'false', blockEnabled: true });
  assert.equal(falseResult.allowed, false);
  assert.equal(falseResult.blocked, true);
  assert.equal(falseResult.gateSignal, 'block');
  assert.equal(falseResult.status, 'blocked');
  assert.equal(falseResult.reason, 'fqmb-false-query-mask-blocked');

  const absentResult = gateDecision({ requestKind: 'decode', verificationResult: 'absent', blockEnabled: true });
  assert.equal(absentResult.allowed, false);
  assert.equal(absentResult.blocked, true);
  assert.equal(absentResult.reason, 'fqmb-false-query-mask-blocked');

  const presentResult = gateDecision({ requestKind: 'seg-token', verificationResult: 'present', blockEnabled: true });
  assert.equal(presentResult.allowed, true);
  assert.equal(presentResult.blocked, false);
  assert.equal(presentResult.gateSignal, 'allow');
  assert.equal(presentResult.status, 'allowed');
  assert.equal(presentResult.reason, null);
});

test('negative', () => {
  const disabledFalse = gateDecision({ requestKind: 'seg-token', verificationResult: 'false', blockEnabled: false });
  assert.equal(disabledFalse.allowed, true);
  assert.equal(disabledFalse.blocked, false);
  assert.equal(disabledFalse.gateSignal, 'allow');
  assert.equal(disabledFalse.status, 'allowed');
  assert.equal(disabledFalse.reason, null);

  const disabledAbsent = gateDecision({ requestKind: 'decode', verificationResult: 'absent', blockEnabled: false });
  assert.equal(disabledAbsent.allowed, true);
  assert.equal(disabledAbsent.blocked, false);
});

test('fail-closed boundaries', () => {
  const missingToggle = gateDecision({ requestKind: 'seg-token', verificationResult: 'present', blockEnabled: null });
  assert.equal(missingToggle.allowed, false);
  assert.equal(missingToggle.reason, 'fqmb-missing-toggle:blockEnabled');

  const disabledInvalid = gateDecision({ requestKind: 'seg-token', verificationResult: 'ambiguous', blockEnabled: false });
  assert.equal(disabledInvalid.allowed, false);
  assert.equal(disabledInvalid.reason, 'fqmb-invalid-verification-result');

  const badKind = gateDecision({ requestKind: 'other', verificationResult: 'present', blockEnabled: true });
  assert.equal(badKind.allowed, false);
  assert.equal(badKind.reason, 'fqmb-invalid-request-kind');

  const empty = gateDecision(null);
  assert.equal(empty.allowed, false);
  assert.equal(empty.reason, 'fqmb-invalid-request-kind');
});

test('metadata', () => {
  assert.equal(name, 'false-query-mask-block');
  assert.equal(typeof apply, 'function');
  assert.equal(Array.isArray(inject), true);
  assert.equal(inject.includes('tools'), true);
  assert.equal(MASK_REQUEST_TOOL, 'fqmb-mask-request');
  assert.equal(SET_BLOCK_TOOL, 'fqmb-set-block');
});

export async function runtimeCheck(ctx, assert) {
  const run = async (toolName, args) => {
    const id = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === id);
    assert.ok(hit, 'missing tool result for ' + toolName);
    return hit.result;
  };

  const errorTextOf = (item) => {
    if (typeof item?.error === 'string') return item.error;
    if (typeof item?.error?.message === 'string') return item.error.message;
    if (typeof item?.error?.reason === 'string') return item.error.reason;
    if (typeof item?.value?.reason === 'string') return item.value.reason;
    return '';
  };

  const assertBlocked = (item, expectedReason) => {
    const rejectedByGuard = item?.isError === true;
    const rejectedByTool = item?.isError === false && item?.value?.blocked === true;
    assert.ok(rejectedByGuard || rejectedByTool, 'expected blocked result, got ' + JSON.stringify(item));
    const producedMaskEvent = item?.value?.maskEventGenerated === true || item?.value?.generatedEvent !== undefined;
    assert.equal(producedMaskEvent, false, 'blocked result must not contain a mask event');
    if (rejectedByGuard) {
      const text = errorTextOf(item);
      assert.ok(text.includes(expectedReason), 'block reason did not match: ' + text);
    } else {
      assert.equal(item.value.allowed, false);
      assert.equal(item.value.gateSignal, 'block');
      assert.equal(item.value.status, 'blocked');
      assert.equal(item.value.maskEventGenerated, false);
      assert.equal(item.value.reason, expectedReason);
    }
  };

  let restoreTo = true;
  try {
    const defs = await ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'tool definitions must be an array');
    assert.ok(defs.some((d) => d && d.name === MASK_REQUEST_TOOL), 'mask tool definition missing');
    assert.ok(defs.some((d) => d && d.name === SET_BLOCK_TOOL), 'toggle tool definition missing');

    const enabled = await run(SET_BLOCK_TOOL, { blockEnabled: true });
    assert.equal(enabled.isError, false, enabled.error?.message);
    assert.equal(enabled.value?.blockEnabled, true);
    if (typeof enabled.value?.previousBlockEnabled === 'boolean') {
      restoreTo = enabled.value.previousBlockEnabled;
    }

    const uid = globalThis.crypto.randomUUID();
    const blockedFalse = await run(MASK_REQUEST_TOOL, {
      queryId: 'fqmb-' + uid + '-false-seg',
      verificationResult: 'false',
      requestKind: 'seg-token'
    });
    assertBlocked(blockedFalse, 'fqmb-false-query-mask-blocked');

    const blockedAbsent = await run(MASK_REQUEST_TOOL, {
      queryId: 'fqmb-' + uid + '-absent-decode',
      verificationResult: 'absent',
      requestKind: 'decode'
    });
    assertBlocked(blockedAbsent, 'fqmb-false-query-mask-blocked');

    const allowedPresent = await run(MASK_REQUEST_TOOL, {
      queryId: 'fqmb-' + uid + '-present-seg',
      verificationResult: 'present',
      requestKind: 'seg-token'
    });
    assert.equal(allowedPresent.isError, false, allowedPresent.error?.message);
    assert.equal(allowedPresent.value?.allowed, true);
    assert.equal(allowedPresent.value?.blocked, false);
    assert.equal(allowedPresent.value?.gateSignal, 'allow');
    assert.equal(allowedPresent.value?.status, 'allowed');
    assert.equal(allowedPresent.value?.maskEventGenerated, true);
    assert.equal(allowedPresent.value?.generatedEvent?.type, 'seg-token');
    assert.equal(allowedPresent.value?.generatedEvent?.token, '[SEG]');

    const disabled = await run(SET_BLOCK_TOOL, { blockEnabled: false });
    assert.equal(disabled.isError, false, disabled.error?.message);
    assert.equal(disabled.value?.blockEnabled, false);

    const allowedDisabledAbsent = await run(MASK_REQUEST_TOOL, {
      queryId: 'fqmb-' + uid + '-absent-disabled-decode',
      verificationResult: 'absent',
      requestKind: 'decode'
    });
    assert.equal(allowedDisabledAbsent.isError, false, allowedDisabledAbsent.error?.message);
    assert.equal(allowedDisabledAbsent.value?.allowed, true);
    assert.equal(allowedDisabledAbsent.value?.blocked, false);
    assert.equal(allowedDisabledAbsent.value?.gateSignal, 'allow');
    assert.equal(allowedDisabledAbsent.value?.status, 'allowed');
    assert.equal(allowedDisabledAbsent.value?.maskEventGenerated, true);
    assert.equal(allowedDisabledAbsent.value?.generatedEvent?.type, 'mask-decode');
  } finally {
    try {
      await run(SET_BLOCK_TOOL, { blockEnabled: restoreTo });
    } catch (err) {
      void err;
    }
  }
}