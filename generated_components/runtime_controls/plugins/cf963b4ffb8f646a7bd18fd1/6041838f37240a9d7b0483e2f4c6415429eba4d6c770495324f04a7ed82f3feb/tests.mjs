// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createLedger,
  applyRecord,
  formatActive,
  listActive,
  evidenceProblems
} from './index.mjs';

function withAssigned(id, overrides = {}) {
  const result = applyRecord(createLedger(), {
    kind: 'obligation-assigned',
    id,
    action: 'reschedule follow-up',
    deadline: '2026-01-02T00:00:00Z',
    owner: 'care-team-a',
    testLocation: 'test-site-a',
    fallbackContactRoute: 'backup-route-a',
    timestamp: '2026-01-01T00:00:00Z',
    ...overrides
  });
  assert.equal(result.ok, true, result.error);
  return result.state;
}

test('positive', () => {
  let ledger = withAssigned('ob-pos');
  let result = applyRecord(ledger, {
    kind: 'admin-closure',
    id: 'ob-pos',
    timestamp: '2026-01-01T01:00:00Z'
  });
  assert.equal(result.ok, true, result.error);
  ledger = result.state;
  result = applyRecord(ledger, {
    kind: 'evidence-result',
    id: 'ob-pos',
    timestamp: '2026-01-01T02:00:00Z',
    patientMatched: true,
    targetMatched: false,
    documentedReview: false,
    followUpCompletedOrAssigned: false,
    stale: false,
    conflicting: false
  });
  assert.equal(result.ok, true, result.error);
  ledger = result.state;
  const text = formatActive(ledger);
  assert.ok(text.includes('ob-pos'), text);
  assert.ok(text.includes('reschedule follow-up'), text);
  assert.ok(text.includes('2026-01-02T00:00:00Z'), text);
  assert.ok(text.includes('care-team-a'), text);
  assert.ok(text.includes('test-site-a'), text);
  assert.ok(text.includes('backup-route-a'), text);
  assert.ok(text.includes('2026-01-01T02:00:00Z'), text);
  assert.ok(text.includes('adminClosed=yes'), text);
});

test('negative', () => {
  let ledger = withAssigned('ob-neg');
  let result = applyRecord(ledger, {
    kind: 'admin-closure',
    id: 'ob-neg',
    timestamp: '2026-01-01T01:00:00Z'
  });
  assert.equal(result.ok, true, result.error);
  ledger = result.state;
  result = applyRecord(ledger, {
    kind: 'evidence-result',
    id: 'ob-neg',
    timestamp: '2026-01-01T02:00:00Z',
    patientMatched: true,
    targetMatched: true,
    documentedReview: true,
    followUpCompletedOrAssigned: true,
    stale: false,
    conflicting: false
  });
  assert.equal(result.ok, true, result.error);
  ledger = result.state;
  assert.equal(listActive(ledger).length, 0);
  assert.equal(formatActive(ledger), '');
});

test('completion evidence criteria', () => {
  assert.deepEqual(evidenceProblems(null), ['absent-completion-evidence']);
  const base = {
    patientMatched: true,
    targetMatched: true,
    documentedReview: true,
    followUpCompletedOrAssigned: true,
    stale: false,
    conflicting: false
  };
  assert.deepEqual(evidenceProblems(base), []);
  assert.deepEqual(evidenceProblems({ ...base, stale: true }), ['stale-evidence']);
  assert.deepEqual(evidenceProblems({ ...base, conflicting: true }), ['conflicting-evidence']);
  assert.ok(evidenceProblems({ ...base, patientMatched: false }).includes('patient-match-not-confirmed'));
  assert.ok(evidenceProblems({ ...base, targetMatched: false }).includes('target-match-not-confirmed'));
  assert.ok(evidenceProblems({ ...base, documentedReview: false }).includes('documented-review-not-confirmed'));
  assert.ok(evidenceProblems({ ...base, followUpCompletedOrAssigned: false }).includes('follow-up-not-completed-or-assigned'));
});

test('blocked evidence keeps obligation active', () => {
  const base = {
    patientMatched: true,
    targetMatched: true,
    documentedReview: true,
    followUpCompletedOrAssigned: true,
    stale: false,
    conflicting: false
  };
  const variants = [
    ['absent', null],
    ['stale', { ...base, stale: true }],
    ['conflicting', { ...base, conflicting: true }],
    ['patient-mismatch', { ...base, patientMatched: false }],
    ['target-mismatch', { ...base, targetMatched: false }],
    ['review-missing', { ...base, documentedReview: false }],
    ['follow-up-missing', { ...base, followUpCompletedOrAssigned: false }]
  ];
  for (const [label, evidence] of variants) {
    const id = 'ob-' + label;
    let ledger = withAssigned(id);
    let result = applyRecord(ledger, {
      kind: 'admin-closure',
      id,
      timestamp: '2026-01-01T01:00:00Z'
    });
    assert.equal(result.ok, true, result.error);
    ledger = result.state;
    if (evidence) {
      result = applyRecord(ledger, {
        kind: 'evidence-result',
        id,
        timestamp: '2026-01-01T02:00:00Z',
        ...evidence
      });
      assert.equal(result.ok, true, result.error);
      ledger = result.state;
    }
    assert.equal(listActive(ledger).length, 1, label);
    assert.ok(formatActive(ledger).includes(id), label);
  }
});

test('admin closure remains distinct from fulfillment', () => {
  let ledger = withAssigned('ob-admin');
  assert.ok(formatActive(ledger).includes('ob-admin'));
  const result = applyRecord(ledger, {
    kind: 'admin-closure',
    id: 'ob-admin',
    timestamp: '2026-01-01T01:00:00Z'
  });
  assert.equal(result.ok, true, result.error);
  ledger = result.state;
  assert.equal(listActive(ledger).length, 1);
  assert.ok(formatActive(ledger).includes('ob-admin'));
  assert.ok(formatActive(ledger).includes('adminClosed=yes'));
});

test('authorized cancellation needs authorization and rationale', () => {
  const original = withAssigned('ob-cancel');
  let result = applyRecord(original, {
    kind: 'authorized-cancel',
    id: 'ob-cancel',
    authorized: false,
    rationale: 'documented reason',
    timestamp: '2026-01-01T02:00:00Z'
  });
  assert.equal(result.ok, false);
  assert.equal(listActive(result.state).length, 1);
  result = applyRecord(original, {
    kind: 'authorized-cancel',
    id: 'ob-cancel',
    authorized: true,
    rationale: '   ',
    timestamp: '2026-01-01T02:00:00Z'
  });
  assert.equal(result.ok, false);
  assert.equal(listActive(result.state).length, 1);
  result = applyRecord(original, {
    kind: 'authorized-cancel',
    id: 'ob-cancel',
    authorized: true,
    rationale: 'reviewed and cancelled by authorized clinician',
    timestamp: '2026-01-01T02:00:00Z'
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(listActive(result.state).length, 0);
  assert.equal(formatActive(result.state), '');
});

test('owner transfer requires acceptance and does not close', () => {
  let ledger = withAssigned('ob-transfer');
  let result = applyRecord(ledger, {
    kind: 'owner-transfer',
    id: 'ob-transfer',
    newOwner: 'care-team-b',
    accepted: false,
    timestamp: '2026-01-01T02:00:00Z'
  });
  assert.equal(result.ok, true, result.error);
  ledger = result.state;
  assert.ok(formatActive(ledger).includes('care-team-a'));
  assert.equal(formatActive(ledger).includes('care-team-b'), false);
  assert.equal(listActive(ledger).length, 1);
  result = applyRecord(ledger, {
    kind: 'owner-transfer',
    id: 'ob-transfer',
    newOwner: 'care-team-b',
    accepted: true,
    timestamp: '2026-01-01T02:05:00Z'
  });
  assert.equal(result.ok, true, result.error);
  ledger = result.state;
  assert.ok(formatActive(ledger).includes('care-team-b'));
  assert.equal(listActive(ledger).length, 1);
});

test('invalid records leave ledger unchanged', () => {
  const empty = createLedger();
  let result = applyRecord(empty, null);
  assert.equal(result.ok, false);
  result = applyRecord(empty, {
    kind: 'obligation-assigned',
    id: '',
    action: 'a',
    deadline: 'd',
    owner: 'o'
  });
  assert.equal(result.ok, false);
  result = applyRecord(empty, { kind: 'unknown-kind', id: 'x' });
  assert.equal(result.ok, false);
  result = applyRecord(empty, {
    kind: 'evidence-result',
    id: 'missing',
    timestamp: '2026-01-01T02:00:00Z',
    patientMatched: true,
    targetMatched: true,
    documentedReview: true,
    followUpCompletedOrAssigned: true,
    stale: false,
    conflicting: false
  });
  assert.equal(result.ok, false);
  assert.equal(listActive(result.state).length, 0);
  assert.equal(formatActive(empty), '');
  const existing = withAssigned('ob-dup');
  result = applyRecord(existing, {
    kind: 'obligation-assigned',
    id: 'ob-dup',
    action: 'another',
    deadline: '2026-01-03T00:00:00Z',
    owner: 'care-team-c',
    timestamp: '2026-01-01T03:00:00Z'
  });
  assert.equal(result.ok, false);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('medContextMemory');
  assert.ok(service && typeof service.record === 'function', 'medContextMemory service is not registered');
  const id = 'ob-' + globalThis.crypto.randomUUID();
  const action = 'reschedule-follow-up-' + id;
  const deadLine = '2026-12-31T12:00:00Z';
  const owner = 'care-team-runtime';
  const location = 'test-site-runtime';
  const fallback = 'backup-route-runtime';
  const adminAt = '2026-12-20T10:00:00Z';
  const evidenceAt = '2026-12-20T10:05:00Z';
  const verifiedAt = '2026-12-20T10:10:00Z';
  try {
    const initial = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.equal(initial.includes(id), false, 'new obligation id must not exist before recording');
    let result = service.record({
      kind: 'obligation-assigned',
      id,
      action,
      deadline: deadLine,
      owner,
      testLocation: location,
      fallbackContactRoute: fallback,
      timestamp: adminAt
    });
    assert.equal(result.ok, true, result.error);
    result = service.record({ kind: 'admin-closure', id, timestamp: adminAt });
    assert.equal(result.ok, true, result.error);
    result = service.record({
      kind: 'evidence-result',
      id,
      timestamp: evidenceAt,
      patientMatched: true,
      targetMatched: false,
      documentedReview: true,
      followUpCompletedOrAssigned: false,
      stale: false,
      conflicting: false
    });
    assert.equal(result.ok, true, result.error);
    const retained = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.ok(retained.includes(id), 'admin-closed but unverified obligation must be injected');
    assert.ok(retained.includes(deadLine), 'deadline must be injected');
    assert.ok(retained.includes(owner), 'owner must be injected');
    assert.ok(retained.includes(location), 'test location must be injected');
    assert.ok(retained.includes(fallback), 'fallback route must be injected');
    assert.ok(retained.includes(evidenceAt), 'verification timestamp must be injected');
    result = service.record({
      kind: 'evidence-result',
      id,
      timestamp: verifiedAt,
      patientMatched: true,
      targetMatched: true,
      documentedReview: true,
      followUpCompletedOrAssigned: true,
      stale: false,
      conflicting: false
    });
    assert.equal(result.ok, true, result.error);
    const cleared = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.equal(cleared.includes(id), false, 'verified obligation must not be injected');
  } finally {
    if (service && typeof service.reset === 'function') service.reset();
  }
}
