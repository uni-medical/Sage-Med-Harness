// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeVote,
  aggregateVotes,
  decideNextRound,
  mergeAdvice,
  buildRevisionRequest,
  buildRevisionMessage,
  deliverRevisionToAgent,
  createConsultation,
  summarizeConsultation,
} from './index.mjs';

test('normalizeVote accepts YES/NO forms', () => {
  assert.equal(normalizeVote('YES'), 'yes');
  assert.equal(normalizeVote(' no '), 'no');
  assert.equal(normalizeVote(true), 'yes');
  assert.equal(normalizeVote(false), 'no');
});

test('normalizeVote rejects ambiguous output', () => {
  assert.throws(() => normalizeVote('maybe'), TypeError);
  assert.throws(() => normalizeVote(1), TypeError);
  assert.throws(() => normalizeVote(null), TypeError);
});

test('aggregateVotes counts and collects dissent advice', () => {
  const agg = aggregateVotes([
    { expert: 'cardiology', vote: 'YES' },
    { expert: 'neurology', vote: 'NO', advice: 'drop propranolol' },
    { expert: 'pulmonology', vote: 'yes' },
  ]);
  assert.equal(agg.total, 3);
  assert.equal(agg.yes, 2);
  assert.equal(agg.no, 1);
  assert.equal(agg.unanimous, false);
  assert.deepEqual(agg.dissenters, ['neurology']);
  assert.equal(agg.advice.length, 1);
  assert.equal(agg.advice[0].text, 'drop propranolol');
});

test('aggregateVotes rejects empty and malformed input', () => {
  assert.throws(() => aggregateVotes([]), TypeError);
  assert.throws(() => aggregateVotes('x'), TypeError);
  assert.throws(() => aggregateVotes([{ expert: '', vote: 'yes' }]), TypeError);
  assert.throws(() => aggregateVotes([{ expert: 'a', vote: 'perhaps' }]), TypeError);
});

test('decideNextRound stops on unanimity', () => {
  const d = decideNextRound({ unanimous: true }, 1, 5);
  assert.equal(d.continue, false);
  assert.equal(d.reason, 'unanimous');
});

test('decideNextRound stops at max rounds with dissent', () => {
  const d = decideNextRound({ unanimous: false }, 5, 5);
  assert.equal(d.continue, false);
  assert.equal(d.reason, 'max-rounds');
});

test('decideNextRound continues before max rounds', () => {
  const d = decideNextRound({ unanimous: false }, 2, 5);
  assert.equal(d.continue, true);
  assert.equal(d.reason, 'dissent');
});

test('mergeAdvice deduplicates and preserves order', () => {
  const merged = mergeAdvice([
    { expert: 'a', text: 'fix x' },
    { expert: 'b', text: 'fix y' },
    { expert: 'a', text: 'fix x' },
  ]);
  assert.equal(merged, '- [a] fix x\n- [b] fix y');
});

test('buildRevisionRequest carries dissenters and advice block', () => {
  const req = buildRevisionRequest({
    report: 'initial report',
    aggregate: { dissenters: ['a'], advice: [{ expert: 'a', text: 'tighten claim' }] },
    round: 2,
  });
  assert.equal(req.round, 2);
  assert.equal(req.report, 'initial report');
  assert.deepEqual(req.dissenters, ['a']);
  assert.match(req.adviceBlock, /tighten claim/);
  assert.match(req.instruction, /Revise the report/);
});

test('buildRevisionMessage carries report, round and merged advice', () => {
  const req = buildRevisionRequest({
    report: 'initial report',
    aggregate: {
      dissenters: ['cardiology'],
      advice: [{ expert: 'cardiology', text: 'remove propranolol' }],
    },
    round: 3,
  });
  const text = buildRevisionMessage(req);
  assert.match(text, /Round 3/);
  assert.match(text, /initial report/);
  assert.match(text, /cardiology/);
  assert.match(text, /remove propranolol/);
  assert.match(text, /Revise the report/);
});

test('deliverRevisionToAgent enqueues a real user followup message', () => {
  const calls = [];
  const agent = {
    followup(message) {
      calls.push(message);
    },
  };
  const req = buildRevisionRequest({
    report: 'initial report',
    aggregate: {
      dissenters: ['cardiology'],
      advice: [{ expert: 'cardiology', text: 'remove propranolol' }],
    },
    round: 1,
  });
  const delivery = deliverRevisionToAgent(agent, req);
  assert.equal(delivery.injected, true);
  assert.equal(delivery.round, 1);
  assert.equal(calls.length, 1);
  const message = calls[0];
  assert.equal(message.role, 'user');
  assert.equal(message.source.kind, 'user');
  assert.match(message.id, /^[0-9a-f-]{36}$/);
  assert.equal(Array.isArray(message.content), true);
  assert.equal(message.content[0].type, 'text');
  assert.match(message.content[0].text, /initial report/);
  assert.match(message.content[0].text, /remove propranolol/);
  assert.throws(() => deliverRevisionToAgent(null, req), TypeError);
});

test('consultation reaches unanimity in one round', () => {
  const c = createConsultation({ experts: 2, maxRounds: 5 });
  c.start('r0');
  const out = c.submitRound([
    { expert: 'a', vote: 'yes' },
    { expert: 'b', vote: 'yes' },
  ]);
  assert.equal(out.continue, false);
  assert.equal(out.reason, 'unanimous');
  assert.equal(c.snapshot().finished, true);
});

test('consultation revises then converges', () => {
  const c = createConsultation({ experts: 2, maxRounds: 5 });
  c.start('r0');
  const r1 = c.submitRound([
    { expert: 'a', vote: 'yes' },
    { expert: 'b', vote: 'no', advice: 'remove drug X' },
  ]);
  assert.equal(r1.continue, true);
  assert.match(r1.revision.adviceBlock, /remove drug X/);
  c.applyRevision('r1');
  const r2 = c.submitRound([
    { expert: 'a', vote: 'yes' },
    { expert: 'b', vote: 'yes' },
  ]);
  assert.equal(r2.continue, false);
  assert.equal(r2.reason, 'unanimous');
  assert.equal(c.snapshot().report, 'r1');
});

test('consultation stops at max rounds with persistent dissent', () => {
  const c = createConsultation({ experts: 2, maxRounds: 2 });
  c.start('r0');
  c.submitRound([
    { expert: 'a', vote: 'yes' },
    { expert: 'b', vote: 'no', advice: 'x' },
  ]);
  c.applyRevision('r1');
  const out = c.submitRound([
    { expert: 'a', vote: 'yes' },
    { expert: 'b', vote: 'no', advice: 'y' },
  ]);
  assert.equal(out.continue, false);
  assert.equal(out.reason, 'max-rounds');
  const summary = summarizeConsultation(c.snapshot());
  assert.equal(summary.rounds, 2);
  assert.equal(summary.totalNo, 2);
  assert.deepEqual(summary.persistentDissenters, ['b']);
});

test('consultation rejects wrong vote count and post-finish calls', () => {
  const c = createConsultation({ experts: 2, maxRounds: 3 });
  c.start('r0');
  assert.throws(() => c.submitRound([{ expert: 'a', vote: 'yes' }]), /expected 2 votes/);
  c.submitRound([
    { expert: 'a', vote: 'yes' },
    { expert: 'b', vote: 'yes' },
  ]);
  assert.throws(() => c.submitRound([
    { expert: 'a', vote: 'yes' },
    { expert: 'b', vote: 'yes' },
  ]), /already finished/);
});

function serviceFrom(ctx) {
  if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
    const viaReflect = ctx.reflect.get('medagentsConsensusFeedback');
    if (viaReflect) return viaReflect;
  }
  return ctx ? ctx.medagentsConsensusFeedback : undefined;
}

async function waitFor(predicate, timeoutMs = 1000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return predicate();
}

/**
 * Real-host runtime exercise. It never fabricates a ctx: the host passes the
 * live context, creates real sessions through ctx.sessions, and the service is
 * resolved through the published capability. Injection into a live Agent is
 * exercised by the independent integration check, which owns a real Agent.
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx required');
  assert.equal(typeof ctx.sessions?.create, 'function', 'ctx.sessions.create required');
  if (ctx.agents) {
    assert.equal(typeof ctx.agents.get, 'function', 'ctx.agents.get must be available when agents service is present');
  }

  const svc = serviceFrom(ctx);
  assert.ok(svc, 'medagentsConsensusFeedback service must be provided');
  assert.equal(svc.config.experts, 5);
  assert.equal(svc.config.maxRounds, 5);

  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.equal(typeof session?.id, 'string');
  const msg = (text) => ({
    id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  });
  session.append('user/message', msg('runtime check event one'), { surfaceOp: 'append' });
  session.append('user/message', msg('runtime check event two'), { surfaceOp: 'append' });
  const observed = await waitFor(() => svc.observedEvents(session.id) >= 2, 2000);
  assert.equal(observed, true, 'service must observe real session events');

  assert.equal(svc.snapshot('missing-session'), null);
  assert.equal(svc.observedEvents('missing-session'), 0);
  assert.throws(() => svc.vote('missing-session', []), /no active consultation/);

  svc.begin(session.id, 'initial synthesized report');
  assert.throws(() => svc.begin(session.id, 'again'), /already active/);

  const votes = [];
  for (let i = 0; i < 5; i += 1) {
    votes.push({
      expert: `expert-${i}`,
      vote: i === 0 ? 'NO' : 'YES',
      advice: i === 0 ? 'remove unsupported claim' : undefined,
    });
  }
  const round1 = svc.vote(session.id, votes);
  assert.equal(round1.continue, true);
  assert.equal(round1.no, 1);
  assert.deepEqual(round1.dissenters, ['expert-0']);
  assert.match(round1.revision.adviceBlock, /remove unsupported claim/);
  assert.equal(round1.delivery.round, 1, 'dissent round must attempt delivery');

  const snap1 = svc.snapshot(session.id);
  assert.equal(snap1.finished, false);
  assert.equal(snap1.rounds.length, 1);
  assert.equal(snap1.rounds[0].no, 1);

  svc.revise(session.id, 'revised report');
  const round2 = svc.vote(session.id, votes.map((v) => ({ expert: v.expert, vote: 'YES' })));
  assert.equal(round2.continue, false);
  assert.equal(round2.reason, 'unanimous');
  assert.equal(round2.delivery, undefined, 'unanimous rounds must not inject');
  const summary = svc.summary(session.id);
  assert.equal(summary.finished, true);
  assert.equal(summary.rounds, 2);
  assert.equal(summary.stopReason, 'unanimous');
  assert.equal(summary.totalVotes, 10);
  assert.equal(summary.totalNo, 1);

  assert.throws(() => svc.vote(session.id, votes), /already finished/);

  const budget = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  svc.begin(budget.id, 'budget report');
  for (let round = 1; round <= 5; round += 1) {
    if (round > 1) svc.revise(budget.id, `budget report r${round - 1}`);
    const out = svc.vote(budget.id, votes);
    assert.equal(out.round, round);
    if (round < 5) {
      assert.equal(out.continue, true);
      assert.equal(out.reason, 'dissent');
    } else {
      assert.equal(out.continue, false);
      assert.equal(out.reason, 'max-rounds');
      assert.equal(out.delivery, undefined, 'max-rounds must not inject');
    }
  }
  const budgetSummary = svc.summary(budget.id);
  assert.equal(budgetSummary.finished, true);
  assert.equal(budgetSummary.rounds, 5);
  assert.equal(budgetSummary.stopReason, 'max-rounds');
  assert.ok(budgetSummary.persistentDissenters.includes('expert-0'));

  const boundary = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  svc.begin(boundary.id, 'boundary report');
  assert.throws(() => svc.vote(boundary.id, votes.slice(0, 4)), /expected 5 votes/);
  assert.throws(
    () => svc.vote(boundary.id, votes.map((v) => ({ ...v, vote: 'maybe' }))),
    /YES\/NO/,
  );
  assert.equal(svc.snapshot(boundary.id).rounds.length, 0, 'rejected rounds must not mutate state');
}