// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  evaluateDeletionGate,
  evaluateVisibilityGate
} from './index.mjs';

const POLICY = { threshold: 0.988, protectedClasses: ['never-forget', 'uncertain'] };

test('plugin surface', () => {
  assert.equal(name, 'stam-permissions-gate');
  assert.deepEqual(inject, ['tools']);
  assert.equal(typeof apply, 'function');
});

test('positive', () => {
  const candidate = {
    candidateId: 'candidate-positive',
    score: 0.995,
    protectionClass: 'safe-to-forget',
    updaterProposedDelete: false
  };
  const allowed = evaluateDeletionGate(candidate, POLICY, true);
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.retained, null);

  const below = evaluateDeletionGate({ ...candidate, score: 0.5 }, POLICY, true);
  assert.equal(below.allowed, false);
  assert.deepEqual(below.retained, { store: 'HISTORY', candidateId: 'candidate-positive' });

  const protectedCandidate = evaluateDeletionGate({ ...candidate, protectionClass: 'never-forget' }, POLICY, true);
  assert.equal(protectedCandidate.allowed, false);
  assert.equal(protectedCandidate.retained.store, 'HISTORY');

  const readAuthorized = evaluateVisibilityGate(
    { questionId: 'q1', candidateId: 'm1', action: 'read', evidenceNoteIds: ['noteA'] },
    new Set(['noteA', 'noteB']),
    true
  );
  assert.equal(readAuthorized.allowed, true);

  const stateVisible = evaluateVisibilityGate(
    { questionId: 'q1', candidateId: 'm1', action: 'state-change', evidenceNoteIds: ['noteA', 'noteB'] },
    new Set(['noteA', 'noteB']),
    true
  );
  assert.equal(stateVisible.allowed, true);

  const futureOnly = evaluateVisibilityGate(
    { questionId: 'q1', candidateId: 'm1', action: 'state-change', evidenceNoteIds: ['noteA', 'futureNote'] },
    new Set(['noteA']),
    true
  );
  assert.equal(futureOnly.allowed, false);
  assert.equal(futureOnly.retained.stateChanged, false);
  assert.equal(futureOnly.retained.accessed, false);
});

test('negative', () => {
  const qualifying = {
    candidateId: 'candidate-negative',
    score: 0.995,
    protectionClass: 'safe-to-forget',
    updaterProposedDelete: false
  };
  const deletionOff = evaluateDeletionGate(qualifying, POLICY, false);
  assert.equal(deletionOff.allowed, false);
  assert.deepEqual(deletionOff.retained, { store: 'HISTORY', candidateId: 'candidate-negative' });
  assert.ok(String(deletionOff.reason).includes('deletion gate disabled'));

  const visibilityOff = evaluateVisibilityGate(
    { questionId: 'q2', candidateId: 'm2', action: 'read', evidenceNoteIds: ['futureNote'] },
    new Set(['noteA']),
    false
  );
  assert.equal(visibilityOff.allowed, true);
  assert.ok(String(visibilityOff.reason).includes('visibility gate disabled'));
});

test('fail closed and boundary checks', () => {
  assert.equal(evaluateDeletionGate({ candidateId: 'c', score: 0.9, protectionClass: 'safe-to-forget' }, null, true).allowed, false);
  assert.equal(evaluateDeletionGate({ candidateId: 'c', score: 0.9, protectionClass: 'safe-to-forget' }, { threshold: Number.NaN, protectedClasses: ['never-forget'] }, true).allowed, false);
  assert.equal(evaluateDeletionGate({ candidateId: 'c', score: 0.9, protectionClass: 'uncertain' }, POLICY, true).allowed, false);
  assert.equal(evaluateDeletionGate({ candidateId: 'c', score: 0.988, protectionClass: 'safe-to-forget' }, POLICY, true).allowed, true);
  assert.equal(evaluateDeletionGate({ candidateId: 'c', score: 0.987, protectionClass: 'safe-to-forget' }, POLICY, true).allowed, false);
  assert.equal(evaluateDeletionGate({ candidateId: 'c', score: Number.NaN, protectionClass: 'safe-to-forget' }, POLICY, true).allowed, false);
  assert.equal(evaluateDeletionGate(null, POLICY, true).allowed, false);

  assert.equal(evaluateVisibilityGate({ questionId: 'q', candidateId: 'm', action: 'read', evidenceNoteIds: ['a'] }, undefined, true).allowed, false);
  assert.equal(evaluateVisibilityGate({ questionId: 'q', candidateId: 'm', action: 'read', evidenceNoteIds: [] }, new Set(['a']), true).allowed, false);
  assert.equal(evaluateVisibilityGate({ questionId: 'q', candidateId: 'm', action: 'bogus', evidenceNoteIds: ['a'] }, new Set(['a']), true).allowed, false);
  assert.equal(evaluateVisibilityGate({ questionId: 'q', candidateId: 'm', action: 'read', evidenceNoteIds: ['a', 'c'] }, new Set(['a', 'b']), true).allowed, false);
  assert.equal(evaluateVisibilityGate({ questionId: 'q', candidateId: 'm', action: 'read', evidenceNoteIds: ['a'] }, new Set(), true).allowed, false);
});

test('proposal independence', () => {
  const base = { candidateId: 'c-proposal', score: 0.995, protectionClass: 'safe-to-forget' };
  const withoutProposal = evaluateDeletionGate({ ...base, updaterProposedDelete: false }, POLICY, true);
  const withProposal = evaluateDeletionGate({ ...base, updaterProposedDelete: true }, POLICY, true);
  assert.equal(withoutProposal.allowed, true);
  assert.equal(withProposal.allowed, true);
  assert.deepEqual(withoutProposal, withProposal);

  const lowWithProposal = evaluateDeletionGate({ ...base, score: 0.4, updaterProposedDelete: true }, POLICY, true);
  assert.equal(lowWithProposal.allowed, false);
});

export async function runtimeCheck(ctx, assert) {
  const gate = ctx.reflect.get('stamPermGate');
  assert.ok(gate && typeof gate.setControl === 'function', 'stamPermGate service is not available');
  const old = gate.getConfiguration();
  const base = 'stamPermProbe-' + globalThis.crypto.randomUUID();
  const threshold = 0.75;
  const protectedClasses = ['never-forget', 'uncertain'];

  const callTool = async (toolName, args, suffix) => {
    const callId = base + '-call-' + suffix;
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(args)
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, `missing tool result for ${callId}`);
    return hit.result;
  };
  const errorText = (result) => String(result && result.error ? (result.error.message ?? result.error) : '');

  try {
    gate.setControl('deletion', true);
    gate.setControl('visibility', true);
    gate.setDeletionPolicy({ threshold, protectedClasses });
    const qOk = base + '-q-ok';
    const qEmpty = base + '-q-empty';
    const qMissing = base + '-q-missing';
    const noteA = base + '-note-a';
    const noteB = base + '-note-b';
    const future = base + '-note-future';
    gate.setQuestionAuthorization(qOk, [noteA, noteB]);
    gate.setQuestionAuthorization(qEmpty, []);

    const allowedDeletion = await callTool('stam-perm-permanent-deletion', {
      candidateId: base + '-candidate-allow',
      score: 0.9,
      protectionClass: 'safe-to-forget',
      updaterProposedDelete: false
    }, 'deletion-allow');
    assert.equal(allowedDeletion.isError, false, errorText(allowedDeletion) || 'deletion allow path failed');
    assert.equal(allowedDeletion.value.allowed, true);

    const blockedLow = await callTool('stam-perm-permanent-deletion', {
      candidateId: base + '-candidate-low',
      score: 0.4,
      protectionClass: 'safe-to-forget'
    }, 'deletion-low');
    assert.equal(blockedLow.isError, true, 'below-threshold deletion must be intercepted');
    assert.ok(errorText(blockedLow).includes('below calibrated threshold'), errorText(blockedLow));

    const blockedProtected = await callTool('stam-perm-permanent-deletion', {
      candidateId: base + '-candidate-protected',
      score: 0.9,
      protectionClass: 'never-forget'
    }, 'deletion-protected');
    assert.equal(blockedProtected.isError, true, 'protected deletion must be intercepted');
    assert.ok(errorText(blockedProtected).includes('protected class'), errorText(blockedProtected));

    const readAllowed = await callTool('stam-perm-source-access', {
      questionId: qOk,
      candidateId: base + '-m-read-ok',
      action: 'read',
      evidenceNoteIds: [noteA]
    }, 'read-ok');
    assert.equal(readAllowed.isError, false, errorText(readAllowed) || 'authorized read failed');
    assert.equal(readAllowed.value.allowed, true);

    const stateAllowed = await callTool('stam-perm-source-access', {
      questionId: qOk,
      candidateId: base + '-m-state-ok',
      action: 'state-change',
      evidenceNoteIds: [noteA, noteB]
    }, 'state-ok');
    assert.equal(stateAllowed.isError, false, errorText(stateAllowed) || 'visible state change failed');
    assert.equal(stateAllowed.value.allowed, true);

    const readDenied = await callTool('stam-perm-source-access', {
      questionId: qOk,
      candidateId: base + '-m-read-bad',
      action: 'read',
      evidenceNoteIds: [future]
    }, 'read-bad');
    assert.equal(readDenied.isError, true, 'unauthorized read must be rejected');
    assert.ok(errorText(readDenied).includes('not authorized or visible'), errorText(readDenied));

    const stateDenied = await callTool('stam-perm-source-access', {
      questionId: qOk,
      candidateId: base + '-m-state-bad',
      action: 'state-change',
      evidenceNoteIds: [noteA, future]
    }, 'state-bad');
    assert.equal(stateDenied.isError, true, 'invisible successor must not change state');
    assert.ok(errorText(stateDenied).includes('not authorized or visible'), errorText(stateDenied));

    const missingAuth = await callTool('stam-perm-source-access', {
      questionId: qMissing,
      candidateId: base + '-m-missing',
      action: 'read',
      evidenceNoteIds: [noteA]
    }, 'missing-auth');
    assert.equal(missingAuth.isError, true, 'missing authorization set must fail closed');
    assert.ok(errorText(missingAuth).includes('missing authorization set'), errorText(missingAuth));

    const emptyAuth = await callTool('stam-perm-source-access', {
      questionId: qEmpty,
      candidateId: base + '-m-empty',
      action: 'read',
      evidenceNoteIds: [noteA]
    }, 'empty-auth');
    assert.equal(emptyAuth.isError, true, 'empty authorization set must fail closed');
    assert.ok(errorText(emptyAuth).includes('not authorized or visible'), errorText(emptyAuth));

    gate.setControl('visibility', false);
    const readOff = await callTool('stam-perm-source-access', {
      questionId: qMissing,
      candidateId: base + '-m-off',
      action: 'read',
      evidenceNoteIds: [future]
    }, 'read-off');
    assert.equal(readOff.isError, false, errorText(readOff) || 'visibility gate off must be unrestricted');
    assert.equal(readOff.value.allowed, true);
    assert.ok(String(readOff.value.reason ?? '').includes('visibility gate disabled'));

    const deletionStillBlocked = await callTool('stam-perm-permanent-deletion', {
      candidateId: base + '-candidate-still-low',
      score: 0.4,
      protectionClass: 'safe-to-forget'
    }, 'deletion-still-low');
    assert.equal(deletionStillBlocked.isError, true, 'deletion control must be independent of visibility control');

    gate.setControl('visibility', true);
    gate.setControl('deletion', false);
    const readBlockedAgain = await callTool('stam-perm-source-access', {
      questionId: qOk,
      candidateId: base + '-m-bad-again',
      action: 'read',
      evidenceNoteIds: [future]
    }, 'read-bad-again');
    assert.equal(readBlockedAgain.isError, true, 'visibility control must be independent of deletion control');

    const deletionOff = await callTool('stam-perm-permanent-deletion', {
      candidateId: base + '-candidate-off',
      score: 0.9,
      protectionClass: 'safe-to-forget'
    }, 'deletion-off');
    assert.equal(deletionOff.isError, true, 'deletion gate off must retain candidate in HOSTORY');
    assert.ok(errorText(deletionOff).includes('deletion gate disabled'), errorText(deletionOff));
  } finally {
    try {
      gate.setControl('deletion', old && typeof old.deletionGateEnabled === 'boolean' ? old.deletionGateEnabled : true);
      gate.setControl('visibility', old && typeof old.visibilityGateEnabled === 'boolean' ? old.visibilityGateEnabled : true);
    } catch (error) {}
  }
}