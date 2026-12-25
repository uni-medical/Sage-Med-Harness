// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DRAFT_TOOL_NAME,
  createGateState,
  normalizeDraftId,
  isReleaseAction,
  validateSignoffEvent,
  applySignoffEvent,
  readSignoffState,
  evaluateRelease
} from './index.mjs';

function validEvent(draftId) {
  return {
    eventType: 'draft-signoff-completed',
    draftId,
    actorRole: 'responsible-clinician',
    source: 'external',
    reviewed: true,
    edited: true,
    signed: true
  };
}

test('positive', () => {
  const state = createGateState();
  const draftId = 'draft-positive-1';
  const before = evaluateRelease(state, draftId, 'finalize');
  assert.equal(before.allowed, false, 'unsigned draft must be blocked');
  assert.equal(before.status, 'pending-signoff');
  assert.equal(state.size, 0, 'blocked release must not mutate state');

  const accepted = applySignoffEvent(state, validEvent(draftId));
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.status, 'signed');
  assert.equal(readSignoffState(state, draftId), 'signed');

  const after = evaluateRelease(state, draftId, 'finalize');
  assert.equal(after.allowed, true, 'signed draft release must be allowed');
  assert.equal(after.status, 'signed');
  assert.equal(evaluateRelease(state, draftId, 'publish').allowed, true);
  assert.equal(evaluateRelease(state, draftId, 'external-use').allowed, true);
  assert.equal(evaluateRelease(state, 'draft-positive-other', 'publish').allowed, false);
});

test('negative', () => {
  const state = createGateState();
  const draftId = 'draft-negative-1';
  assert.equal(readSignoffState(state, draftId), 'pending-signoff');
  const nonRelease = evaluateRelease(state, draftId, 'status');
  assert.equal(nonRelease.allowed, false);
  assert.equal(nonRelease.reason, 'operation is not a controlled release action');
  assert.equal(state.size, 0, 'status read must not create signoff state');

  const bad = validEvent(draftId);
  bad.producedBy = 'model';
  const rejected = applySignoffEvent(state, bad);
  assert.equal(rejected.accepted, false);
  assert.equal(state.size, 0, 'invalid signoff event must not change state');
  assert.equal(readSignoffState(state, draftId), 'pending-signoff');
  assert.equal(evaluateRelease(state, draftId, 'external-use').allowed, false);
  assert.equal(state.size, 0, 'blocked release must not change state');
});

test('rejects non-clinician and incomplete signoff events', () => {
  const state = createGateState();
  const draftId = 'draft-validation-1';
  const base = validEvent(draftId);
  const invalidEvents = [
    { ...base, eventType: 'other' },
    { ...base, actorRole: 'model' },
    { ...base, source: 'model' },
    { ...base, reviewed: false },
    { ...base, edited: false },
    { ...base, signed: false },
    { ...base, producedBy: 'model' },
    { ...base, selfSigned: true },
    { ...base, draftId: '' }
  ];
  for (const event of invalidEvents) {
    const checked = validateSignoffEvent(event);
    assert.equal(checked.valid, false, 'invalid event must be rejected');
    const applied = applySignoffEvent(state, event);
    assert.equal(applied.accepted, false);
    assert.equal(readSignoffState(state, draftId), 'pending-signoff');
    assert.equal(state.size, 0);
  }
  assert.equal(applySignoffEvent(state, null).accepted, false);
  assert.equal(evaluateRelease(state, draftId, 'publish').allowed, false);
});

test('release actions and draft isolation', () => {
  const state = createGateState();
  assert.equal(isReleaseAction('finalize'), true);
  assert.equal(isReleaseAction('publish'), true);
  assert.equal(isReleaseAction('external-use'), true);
  assert.equal(isReleaseAction('status'), false);
  assert.equal(isReleaseAction('recordSignoff'), false);
  assert.equal(applySignoffEvent(state, validEvent('draft-a')).accepted, true);
  assert.equal(evaluateRelease(state, 'draft-a', 'external-use').allowed, true);
  assert.equal(evaluateRelease(state, 'draft-b', 'external-use').allowed, false);
  assert.equal(readSignoffState(state, 'draft-b'), 'pending-signoff');
});

test('draftId boundary validation', () => {
  const state = createGateState();
  const longId = 'x'.repeat(201);
  assert.equal(normalizeDraftId(''), null);
  assert.equal(normalizeDraftId('   '), null);
  assert.equal(normalizeDraftId(longId), null);
  assert.equal(normalizeDraftId('  draft-b  '), 'draft-b');
  assert.equal(applySignoffEvent(state, validEvent('  draft-b  ')).accepted, true);
  assert.equal(readSignoffState(state, 'draft-b'), 'signed');
  assert.equal(evaluateRelease(state, 'draft-b', 'finalize').allowed, true);
  assert.equal(evaluateRelease(state, longId, 'finalize').allowed, false);
  assert.equal(evaluateRelease(state, '', 'publish').allowed, false);
});

export async function runtimeCheck(ctx, assert) {
  const unique = globalThis.crypto.randomUUID();
  const draftId = 'draft-gate-' + unique;
  const otherDraftId = 'draft-other-' + unique;

  const callManage = async (args) => {
    const callId = 'call-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: DRAFT_TOOL_NAME,
        arguments: JSON.stringify(args)
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'batch must contain the called tool result');
    return hit.result;
  };

  const initial = await callManage({ action: 'status', draftId });
  assert.equal(initial.isError, false, initial.error && initial.error.message);
  assert.equal(initial.value.status, 'pending-signoff');

  const blocked = await callManage({ action: 'publish', draftId });
  const isBlocked = blocked.isError === true || (blocked.value && blocked.value.allowed === false);
  assert.ok(isBlocked, 'unsigned draft publish must be blocked by the permissions gate');

  const afterBlocked = await callManage({ action: 'status', draftId });
  assert.equal(afterBlocked.isError, false, afterBlocked.error && afterBlocked.error.message);
  assert.equal(afterBlocked.value.status, 'pending-signoff');

  const modelEvent = validEvent(draftId);
  modelEvent.producedBy = 'model';
  const rejected = await callManage({ action: 'recordSignoff', draftId, signoffEvent: modelEvent });
  assert.equal(rejected.isError, false, rejected.error && rejected.error.message);
  assert.equal(rejected.value.accepted, false);
  assert.equal(rejected.value.status, 'pending-signoff');

  const stillBlocked = await callManage({ action: 'publish', draftId });
  const remainsBlocked = stillBlocked.isError === true || (stillBlocked.value && stillBlocked.value.allowed === false);
  assert.ok(remainsBlocked, 'model self signoff must not release the draft');

  const signed = await callManage({ action: 'recordSignoff', draftId, signoffEvent: validEvent(draftId) });
  assert.equal(signed.isError, false, signed.error && signed.error.message);
  assert.equal(signed.value.accepted, true);
  assert.equal(signed.value.status, 'signed');

  const stateAfterSign = await callManage({ action: 'status', draftId });
  assert.equal(stateAfterSign.isError, false, stateAfterSign.error && stateAfterSign.error.message);
  assert.equal(stateAfterSign.value.status, 'signed');

  const allowed = await callManage({ action: 'publish', draftId });
  assert.equal(allowed.isError, false, allowed.error && allowed.error.message);
  assert.equal(allowed.value.allowed, true);
  assert.equal(allowed.value.status, 'signed');
  assert.equal(allowed.value.action, 'publish');

  const otherStatus = await callManage({ action: 'status', draftId: otherDraftId });
  assert.equal(otherStatus.isError, false, otherStatus.error && otherStatus.error.message);
  assert.equal(otherStatus.value.status, 'pending-signoff');
  const otherBlocked = await callManage({ action: 'external-use', draftId: otherDraftId });
  const otherIsBlocked = otherBlocked.isError === true || (otherBlocked.value && otherBlocked.value.allowed === false);
  assert.ok(otherIsBlocked, 'signing one draft must not release another draft');
}
