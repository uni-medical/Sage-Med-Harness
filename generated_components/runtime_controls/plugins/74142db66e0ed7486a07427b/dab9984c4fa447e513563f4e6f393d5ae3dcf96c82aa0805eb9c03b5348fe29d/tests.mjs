// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { gateSubquestions, selectExpandable } from './index.mjs';

test('positive', () => {
  const gate = gateSubquestions({
    subquestions: [{ id: 'q1' }, { id: 'q2' }],
    candidateAnswers: ['B'],
    matchVerdicts: { q1: true, q2: false },
    active: true
  });
  assert.equal(gate.ok, true);
  assert.deepEqual(gate.terminal, ['q1']);
  assert.deepEqual(gate.pending, ['q2']);
  const selection = selectExpandable(gate, ['q1', 'q2']);
  assert.deepEqual(selection.expandable, ['q2']);
  assert.deepEqual(selection.blocked, ['q1']);
});

test('negative', () => {
  const gate = gateSubquestions({
    subquestions: [{ id: 'q1' }, { id: 'q2' }],
    candidateAnswers: ['B'],
    matchVerdicts: { q1: true, q2: false },
    active: false
  });
  assert.equal(gate.ok, true);
  assert.deepEqual(gate.terminal, []);
  assert.deepEqual(gate.pending, ['q1', 'q2']);
  const selection = selectExpandable(gate, ['q1', 'q2']);
  assert.deepEqual(selection.expandable, ['q1', 'q2']);
  assert.deepEqual(selection.blocked, []);
});

test('open-question-with-no-candidates-keeps-all-pending', () => {
  const gate = gateSubquestions({
    subquestions: [{ id: 'o1' }],
    candidateAnswers: [],
    matchVerdicts: { o1: true },
    active: true
  });
  assert.equal(gate.ok, true);
  assert.deepEqual(gate.terminal, []);
  assert.deepEqual(gate.pending, ['o1']);
});

test('missing-match-verdict-is-rejected-without-split', () => {
  const gate = gateSubquestions({
    subquestions: [{ id: 'q1' }, { id: 'q2' }],
    candidateAnswers: ['B'],
    matchVerdicts: { q1: true },
    active: true
  });
  assert.equal(gate.ok, false);
  assert.equal(gate.reason, 'missing-match-verdict');
  assert.deepEqual(gate.missing, ['q2']);
  assert.deepEqual(gate.terminal, []);
  assert.deepEqual(gate.pending, []);
});

test('inactive-mode-does-not-require-verdicts', () => {
  const gate = gateSubquestions({
    subquestions: [{ id: 'q1' }],
    candidateAnswers: ['B'],
    active: false
  });
  assert.equal(gate.ok, true);
  assert.deepEqual(gate.terminal, []);
  assert.deepEqual(gate.pending, ['q1']);
});

test('default-expansion-uses-pending-only', () => {
  const selection = selectExpandable({ terminal: ['a'], pending: ['b'] });
  assert.deepEqual(selection.expandable, ['b']);
  assert.deepEqual(selection.blocked, []);
});

test('invalid-inputs-throw', () => {
  assert.throws(() => gateSubquestions({
    subquestions: [{ id: 'x' }, { id: 'x' }],
    candidateAnswers: ['A'],
    matchVerdicts: { x: true },
    active: true
  }), /duplicate-subquestion-id/);
  assert.throws(() => gateSubquestions({
    subquestions: [{ id: 'x' }],
    candidateAnswers: [],
    active: 'yes'
  }), /active-must-be-boolean/);
  assert.throws(() => selectExpandable({ terminal: ['a'], pending: ['a'] }), /terminal-pending-overlap/);
});

export async function runtimeCheck(ctx, assertApi) {
  const unique = globalThis.crypto.randomUUID();
  const qTerminal = 'tb-term-' + unique;
  const qPending = 'tb-pend-' + unique;
  const qUnknown = 'tb-unknown-' + unique;
  const recordCallId = 'tb-record-' + unique;
  const recordBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: recordCallId,
      name: 'terminalBranch_record',
      arguments: JSON.stringify({
        subquestions: [{ id: qTerminal }, { id: qPending }],
        candidateAnswers: ['B'],
        matchVerdicts: { [qTerminal]: true, [qPending]: false }
      })
    }],
    signal: new AbortController().signal
  });
  const recordHit = recordBatch.results.find((r) => r.callId === recordCallId);
  assertApi.ok(recordHit);
  const recordItem = recordHit.result;
  assertApi.equal(recordItem.isError, false, recordItem.error?.message);
  assertApi.equal(recordItem.value.ok, true);

  const expanCallId = 'tb-expand-' + unique;
  const expanBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: expanCallId,
      name: 'terminalBranch_expand',
      arguments: JSON.stringify({ nodeIds: [qTerminal, qPending, qUnknown] })
    }],
    signal: new AbortController().signal
  });
  const expanHit = expanBatch.results.find((r) => r.callId === expanCallId);
  assertApi.ok(expanHit);
  const expanItem = expanHit.result;
  assertApi.equal(expanItem.isError, false, expanItem.error?.message);
  assertApi.deepEqual(expanItem.value.expandable, [qPending, qUnknown]);
  assertApi.deepEqual(expanItem.value.blocked, [qTerminal]);

  const openId = 'tb-open-' + unique;
  const openCallId = 'tb-open-record-' + unique;
  const openBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: openCallId,
      name: 'terminalBranch_record',
      arguments: JSON.stringify({
        subquestions: [{ id: openId }],
        candidateAnswers: [],
        matchVerdicts: { [openId]: true }
      })
    }],
    signal: new AbortController().signal
  });
  const openHit = openBatch.results.find((r) => r.callId === openCallId);
  assertApi.ok(openHit);
  assertApi.equal(openHit.result.isError, false, openHit.result.error?.message);
  assertApi.equal(openHit.result.value.ok, true);

  const openExpId = 'tb-open-expand-' + unique;
  const openExpBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: openExpId,
      name: 'terminalBranch_expand',
      arguments: JSON.stringify({ nodeIds: [openId] })
    }],
    signal: new AbortController().signal
  });
  const openExpHit = openExpBatch.results.find((r) => r.callId === openExpId);
  assertApi.ok(openExpHit);
  const openExpItem = openExpHit.result;
  assertApi.equal(openExpItem.isError, false, openExpItem.error?.message);
  assertApi.deepEqual(openExpItem.value.expandable, [openId]);
  assertApi.deepEqual(openExpItem.value.blocked, []);

  const badId = 'tb-bad-' + unique;
  const badCallId = 'tb-bad-record-' + unique;
  const badBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: badCallId,
      name: 'terminalBranch_record',
      arguments: JSON.stringify({
        subquestions: [{ id: badId }],
        candidateAnswers: ['B'],
        matchVerdicts: {}
      })
    }],
    signal: new AbortController().signal
  });
  const badHit = badBatch.results.find((r) => r.callId === badCallId);
  assertApi.ok(badHit);
  assertApi.equal(badHit.result.isError, false, badHit.result.error?.message);
  assertApi.equal(badHit.result.value.ok, false);
  assertApi.equal(badHit.result.value.reason, 'missing-match-verdict');
}