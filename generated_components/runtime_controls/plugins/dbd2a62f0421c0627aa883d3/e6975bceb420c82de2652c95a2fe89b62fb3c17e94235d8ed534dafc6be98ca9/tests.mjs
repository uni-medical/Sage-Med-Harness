// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateIndependentResults,
  resolveDebateBranch,
  createDebateState,
  submitDebateReport,
  buildRolePrompt
} from './index.mjs';

const SAME_RESULTS = [
  { source: 'Angel.R', decision: 'mood disorder', reasons: 'synthetic match' },
  { source: 'Angel.D', decision: 'mood disorder', reasons: 'synthetic scale' },
  { source: 'Angel.C', decision: 'mood disorder', reasons: 'synthetic case' }
];

const NON_SAME_RESULTS = [
  { source: 'Angel.R', decision: 'mood disorder', reasons: 'synthetic match' },
  { source: 'Angel.D', decision: 'no mood disorder', reasons: 'synthetic scale' },
  { source: 'Angel.C', decision: 'mood disorder', reasons: 'synthetic case' }
];

test('positive', () => {
  const routed = resolveDebateBranch(true, NON_SAME_RESULTS);
  assert.equal(routed.branch, 'debate');
  assert.equal(routed.hasConsensus, false);
  assert.equal(routed.labels.length, 2);
  assert.equal(routed.debateRounds.length, 0);

  const state0 = createDebateState({ sessionId: 'session-1', caseId: 'case-1', branchId: 'branch-1', independentResults: NON_SAME_RESULTS });
  assert.equal(state0.status, 'pending:Positive');
  assert.equal(state0.pendingRole, 'Positive');
  assert.equal(state0.round, 1);
  assert.equal(state0.history.length, 0);

  const prompt = buildRolePrompt(state0, 'Positive', 1);
  assert.ok(prompt.includes('Positive'));
  assert.ok(prompt.includes('medIndependentDebate'));
  assert.ok(prompt.includes('branch-1'));

  const p1 = submitDebateReport(state0, { role: 'Positive', argument: 'support round 1' });
  assert.equal(p1.accepted, true);
  assert.equal(p1.nextRole, 'Negative');
  assert.equal(p1.state.pendingRole, 'Negative');
  assert.equal(state0.history.length, 0);

  const n1 = submitDebateReport(p1.state, { role: 'Negative', argument: 'oppose round 1' });
  assert.equal(n1.accepted, true);
  assert.equal(n1.nextRole, 'Judge');
  assert.equal(n1.state.pendingRole, 'Judge');

  const j1 = submitDebateReport(n1.state, { role: 'Judge', argument: 'evaluate round 1', conclude: false });
  assert.equal(j1.accepted, true);
  assert.equal(j1.nextRole, 'Positive');
  assert.equal(j1.state.round, 2);
  assert.equal(j1.state.status, 'pending:Positive');
  assert.equal(j1.finalDecision, undefined);

  const p2 = submitDebateReport(j1.state, { role: 'Positive', argument: 'support round 2' });
  const n2 = submitDebateReport(p2.state, { role: 'Negative', argument: 'oppose round 2' });
  const j2 = submitDebateReport(n2.state, { role: 'Judge', argument: 'evaluate round 2', conclude: false });
  assert.equal(j2.accepted, true);
  assert.equal(j2.state.round, 3);
  assert.equal(j2.finalDecision, undefined);

  const p3 = submitDebateReport(j2.state, { role: 'Positive', argument: 'support round 3' });
  const n3 = submitDebateReport(p3.state, { role: 'Negative', argument: 'oppose round 3' });
  const final = submitDebateReport(n3.state, { role: 'Judge', argument: 'evaluate round 3', conclude: true, finalDecision: 'mood disorder', reasons: 'three rounds of arguments' });
  assert.equal(final.accepted, true);
  assert.equal(final.nextRole, null);
  assert.equal(final.state.status, 'concluded');
  assert.equal(final.state.pendingRole, null);
  assert.equal(final.finalDecision, 'mood disorder');
  assert.equal(final.reasons, 'three rounds of arguments');
  assert.equal(final.state.history.length, 9);
  assert.equal(final.state.history[8].role, 'Judge');
  assert.equal(final.state.history[8].conclude, true);
});

test('negative', () => {
  const aggregated = resolveDebateBranch(true, SAME_RESULTS);
  assert.equal(aggregated.branch, 'aggregated');
  assert.equal(aggregated.debateEnabled, true);
  assert.equal(aggregated.hasConsensus, true);
  assert.equal(aggregated.decision, 'mood disorder');
  assert.equal(aggregated.independentResults.length, 3);
  assert.equal(aggregated.debateRounds.length, 0);

  const disabled = resolveDebateBranch(false, NON_SAME_RESULTS);
  assert.equal(disabled.branch, 'aggregated');
  assert.equal(disabled.debateEnabled, false);
  assert.equal(disabled.hasConsensus, false);
  assert.equal(disabled.decision, null);
  assert.equal(disabled.independentResults.length, 3);
  assert.equal(disabled.debateRounds.length, 0);
});

test('order and edge cases', () => {
  const state0 = createDebateState({ sessionId: 'session-2', caseId: 'case-2', branchId: 'branch-2', independentResults: NON_SAME_RESULTS });
  const early = submitDebateReport(state0, { role: 'Negative', argument: 'too early' });
  assert.equal(early.accepted, false);
  assert.equal(early.reason, 'pending:Positive');
  assert.equal(early.state.pendingRole, 'Positive');
  assert.equal(early.state.history.length, 0);

  const p = submitDebateReport(state0, { role: 'Positive', argument: 'support' });
  const n = submitDebateReport(p.state, { role: 'Negative', argument: 'oppose' });
  assert.throws(() => submitDebateReport(n.state, { role: 'Judge', argument: 'missing conclusion', conclude: true }), Error);
  const after = submitDebateReport(n.state, { role: 'Judge', argument: 'final argument', conclude: true, finalDecision: 'mood disorder', reasons: 'supporting reasons' });
  assert.equal(after.state.status, 'concluded');
  const again = submitDebateReport(after.state, { role: 'Judge', argument: 'again', conclude: false });
  assert.equal(again.accepted, false);
  assert.equal(again.reason, 'debate-concluded');

  assert.throws(() => evaluateIndependentResults([{ source: 'one', decision: 'x' }]), Error);
  assert.throws(() => createDebateState({ sessionId: 's', caseId: 'c', branchId: 'b', independentResults: SAME_RESULTS }), Error);
});

export async function runtimeCheck(ctx, assert) {
  const toolName = 'medIndependentDebate';
  async function callTool(args) {
    const callId = 'medCheck-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'tool result should exist');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  }

  const uid = globalThis.crypto.randomUUID();
  const positiveSession = 'med-debate-check-' + uid;
  const positiveCase = 'case-dispute-' + uid;
  const negativeSession = 'med-debate-check-' + uid + '-same';
  const negativeCase = 'case-same-' + uid;
  let branchId = null;
  try {
    const service = ctx.reflect.get('medIndependentDebateService');
    assert.ok(service, 'plugin service should be registered');

    const positive = await callTool({
      action: 'evaluate',
      sessionId: positiveSession,
      caseId: positiveCase,
      independentResults: [
        { source: 'Angel.R', decision: 'mood disorder', reasons: 'synthetic result A' },
        { source: 'Angel.D', decision: 'no mood disorder', reasons: 'synthetic result B' }
      ]
    });
    assert.equal(positive.accepted, true);
    assert.equal(positive.branch, 'debate');
    assert.equal(positive.scheduledRole, 'Positive');
    assert.equal(positive.status, 'pending:Positive');
    assert.equal(positive.pendingRole, 'Positive');
    assert.equal(positive.round, 1);
    branchId = positive.branchId;
    assert.ok(branchId, 'active branchId should be returned');

    const snap = service.getState(branchId);
    assert.ok(snap, 'active branch should be registered');
    assert.equal(snap.status, 'pending:Positive');
    assert.equal(snap.pendingRole, 'Positive');
    assert.equal(snap.round, 1);

    const negative = await callTool({
      action: 'evaluate',
      sessionId: negativeSession,
      caseId: negativeCase,
      independentResults: [
        { source: 'Angel.R', decision: 'mood disorder', reasons: 'synthetic result A' },
        { source: 'Angel.D', decision: 'mood disorder', reasons: 'synthetic result B' }
      ]
    });
    assert.equal(negative.accepted, true);
    assert.equal(negative.branch, 'aggregated');
    assert.equal(negative.hasConsensus, true);
    assert.equal(negative.decision, 'mood disorder');
    assert.equal(negative.debateRounds.length, 0);
    assert.equal(negative.branchId, null);
  } finally {
    if (branchId) {
      try {
        await callTool({ action: 'cancel', branchId });
      } catch {}
    }
  }
}
