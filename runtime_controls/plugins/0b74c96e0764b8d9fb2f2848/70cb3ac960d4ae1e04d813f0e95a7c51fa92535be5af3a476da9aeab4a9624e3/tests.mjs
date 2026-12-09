// LOCKED: false
// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSharedState,
  postToForum,
  activeDiscussionTrigger,
  decideBranch,
  teamOf,
  castDiscussionVote,
  tallyVotes,
  isConsolidator,
  writeRoster,
  postDiscussionTrigger,
  isStagnant,
  recordExperiment,
  promotionGate,
  recordNoisePair,
  effectiveSigma,
  claimExperiment,
  releaseClaim,
  enqueueProposal,
  nextAgent,
  parseProtocol,
  commitProtocolActions,
  planHeartbeatDispatch,
  describeSharedState,
  analystBrief,
} from './index.mjs';

const AGENTS = [
  { id: 'analyst-a', role: 'analyst' },
  { id: 'analyst-b', role: 'analyst' },
  { id: 'exp-1', role: 'experiment' },
  { id: 'exp-2', role: 'experiment' },
];

function fresh() {
  return createSharedState({ taskSpec: 't', agents: AGENTS });
}

function formRoster(state) {
  const trigger = postDiscussionTrigger(state, { agentId: 'analyst-a', reason: 'cold' });
  castDiscussionVote(state, { agentId: 'analyst-a', vote: 'DISCUSS-DONE', threadId: trigger.id });
  castDiscussionVote(state, { agentId: 'analyst-b', vote: 'DISCUSS-DONE', threadId: trigger.id });
  writeRoster(state, {
    agentId: 'analyst-b',
    threadId: trigger.id,
    proposals: [
      { teamId: 'T1', direction: 'arch', members: ['exp-1'] },
      { teamId: 'T2', direction: 'sched', members: ['exp-2'] },
    ],
  });
  return trigger;
}

/* ---------------- shared state ---------------- */

test('createSharedState rejects bad agents', () => {
  assert.throws(() => createSharedState({ agents: [{ id: '', role: 'analyst' }] }), TypeError);
  assert.throws(() => createSharedState({ agents: [{ id: 'a', role: 'boss' }] }), TypeError);
  assert.throws(() => createSharedState({ agents: 'nope' }), TypeError);
});

test('createSharedState builds empty roster and per-agent queues', () => {
  const s = fresh();
  assert.equal(s.roster.size, 0);
  assert.equal(s.forum.length, 0);
  assert.equal(s.queues.size, 4);
  assert.equal(s.champion, null);
  assert.equal(s.noise.sigma, null);
});

test('postToForum rejects unknown author', () => {
  const s = fresh();
  assert.throws(() => postToForum(s, { author: 'ghost', kind: 'X', body: '' }), Error);
});

/* ---------------- discussion ---------------- */

test('cold start routes every agent to discussion', () => {
  const s = fresh();
  for (const a of AGENTS) assert.equal(decideBranch(s, a.id), 'discussion');
});

test('activeDiscussionTrigger resolves after roster written', () => {
  const s = fresh();
  const trigger = formRoster(s);
  assert.equal(activeDiscussionTrigger(s), null);
  assert.ok(s.forum.some((p) => p.kind === 'ROSTER-WRITTEN' && p.threadId === trigger.id));
});

test('only analysts may post a discussion trigger', () => {
  const s = fresh();
  assert.throws(() => postDiscussionTrigger(s, { agentId: 'exp-1' }), Error);
});

test('duplicate active trigger is rejected', () => {
  const s = fresh();
  postDiscussionTrigger(s, { agentId: 'analyst-a' });
  assert.throws(() => postDiscussionTrigger(s, { agentId: 'analyst-b' }), Error);
});

test('vote tally and majority', () => {
  const s = fresh();
  const t = postDiscussionTrigger(s, { agentId: 'analyst-a' });
  castDiscussionVote(s, { agentId: 'analyst-a', vote: 'DISCUSS-DONE', threadId: t.id });
  castDiscussionVote(s, { agentId: 'analyst-b', vote: 'DISCUSS-MORE', threadId: t.id });
  let tally = tallyVotes(s, t.id);
  assert.deepEqual(tally, { done: 1, more: 1, total: 2, majorityDone: false });
  castDiscussionVote(s, { agentId: 'exp-1', vote: 'DISCUSS-DONE', threadId: t.id });
  tally = tallyVotes(s, t.id);
  assert.equal(tally.done, 2);
  assert.equal(tally.majorityDone, true);
});

test('re-voting overwrites rather than duplicates', () => {
  const s = fresh();
  const t = postDiscussionTrigger(s, { agentId: 'analyst-a' });
  castDiscussionVote(s, { agentId: 'analyst-a', vote: 'DISCUSS-MORE', threadId: t.id });
  castDiscussionVote(s, { agentId: 'analyst-a', vote: 'DISCUSS-DONE', threadId: t.id });
  const votes = s.forum.filter((p) => p.kind === 'VOTE' && p.author === 'analyst-a');
  assert.equal(votes.length, 1);
  assert.equal(votes[0].body, 'DISCUSS-DONE');
});

test('invalid vote value rejected', () => {
  const s = fresh();
  const t = postDiscussionTrigger(s, { agentId: 'analyst-a' });
  assert.throws(
    () => castDiscussionVote(s, { agentId: 'analyst-a', vote: 'MAYBE', threadId: t.id }),
    TypeError,
  );
});

test('consolidator is alphabetically last participating analyst', () => {
  const s = fresh();
  const t = postDiscussionTrigger(s, { agentId: 'analyst-a' });
  castDiscussionVote(s, { agentId: 'analyst-a', vote: 'DISCUSS-DONE', threadId: t.id });
  assert.equal(isConsolidator(s, { agentId: 'analyst-a', threadId: t.id }), true);
  castDiscussionVote(s, { agentId: 'analyst-b', vote: 'DISCUSS-DONE', threadId: t.id });
  assert.equal(isConsolidator(s, { agentId: 'analyst-a', threadId: t.id }), false);
  assert.equal(isConsolidator(s, { agentId: 'analyst-b', threadId: t.id }), true);
  assert.equal(isConsolidator(s, { agentId: 'exp-1', threadId: t.id }), false);
});

test('roster write requires majority DONE', () => {
  const s = fresh();
  const t = postDiscussionTrigger(s, { agentId: 'analyst-a' });
  castDiscussionVote(s, { agentId: 'analyst-a', vote: 'DISCUSS-MORE', threadId: t.id });
  assert.throws(
    () =>
      writeRoster(s, {
        agentId: 'analyst-a',
        threadId: t.id,
        proposals: [{ teamId: 'T1', direction: 'd', members: ['exp-1'] }],
      }),
    Error,
  );
});

test('roster write rejects duplicate membership and unknown members', () => {
  const s = fresh();
  const t = postDiscussionTrigger(s, { agentId: 'analyst-a' });
  castDiscussionVote(s, { agentId: 'analyst-a', vote: 'DISCUSS-DONE', threadId: t.id });
  assert.throws(
    () =>
      writeRoster(s, {
        agentId: 'analyst-a',
        threadId: t.id,
        proposals: [
          { teamId: 'T1', direction: 'd', members: ['exp-1'] },
          { teamId: 'T2', direction: 'e', members: ['exp-1'] },
        ],
      }),
    Error,
  );
  assert.throws(
    () =>
      writeRoster(s, {
        agentId: 'analyst-a',
        threadId: t.id,
        proposals: [{ teamId: 'T1', direction: 'd', members: ['ghost'] }],
      }),
    Error,
  );
});

test('after roster, assigned agents route to normal and unassigned to no-team', () => {
  const s = fresh();
  formRoster(s);
  assert.equal(decideBranch(s, 'exp-1'), 'normal');
  assert.equal(decideBranch(s, 'exp-2'), 'normal');
  assert.equal(decideBranch(s, 'analyst-a'), 'no-team');
  assert.equal(teamOf(s, 'exp-2'), 'T2');
  assert.equal(teamOf(s, 'analyst-a'), null);
});

test('pending result routes experiment agent to resume-result', () => {
  const s = fresh();
  formRoster(s);
  postToForum(s, { author: 'exp-1', kind: 'RESULT-PENDING', body: 'x' });
  assert.equal(decideBranch(s, 'exp-1'), 'resume-result');
  assert.equal(decideBranch(s, 'exp-2'), 'normal');
});

/* ---------------- stagnation ---------------- */

test('isStagnant false before window fills', () => {
  const s = fresh();
  for (let i = 0; i < 9; i += 1) {
    recordExperiment(s, { agentId: 'exp-1', metric: 1, promoted: false });
  }
  assert.equal(isStagnant(s, { window: 10 }), false);
});

test('isStagnant true when last window has no promotion', () => {
  const s = fresh();
  recordExperiment(s, { agentId: 'exp-1', metric: 1, promoted: true });
  for (let i = 0; i < 10; i += 1) {
    recordExperiment(s, { agentId: 'exp-1', metric: 1, promoted: false });
  }
  assert.equal(isStagnant(s, { window: 10 }), true);
});

test('isStagnant false when a promotion is inside the window', () => {
  const s = fresh();
  for (let i = 0; i < 9; i += 1) {
    recordExperiment(s, { agentId: 'exp-1', metric: 1, promoted: false });
  }
  recordExperiment(s, { agentId: 'exp-1', metric: 1, promoted: true });
  assert.equal(isStagnant(s, { window: 10 }), false);
});

test('isStagnant rejects non-positive window', () => {
  const s = fresh();
  assert.throws(() => isStagnant(s, { window: 0 }), TypeError);
});

/* ---------------- noise gate ---------------- */

test('promotionGate three branches', () => {
  assert.equal(promotionGate({ delta: 5, sigma: 1 }), 'promote');
  assert.equal(promotionGate({ delta: 1, sigma: 1 }), 'confirm');
  assert.equal(promotionGate({ delta: 0, sigma: 1 }), 'reject');
  assert.equal(promotionGate({ delta: -3, sigma: 1 }), 'reject');
});

test('promotionGate rejects non-finite inputs', () => {
  assert.throws(() => promotionGate({ delta: NaN, sigma: 1 }), TypeError);
  assert.throws(() => promotionGate({ delta: 1, sigma: Infinity }), TypeError);
  assert.throws(() => promotionGate({ delta: 1, sigma: -1 }), RangeError);
});

test('effectiveSigma is conservative before calibration', () => {
  const s = fresh();
  assert.ok(effectiveSigma(s) > 1e6);
  assert.equal(promotionGate({ delta: 100, sigma: effectiveSigma(s) }), 'reject');
});

test('sigma calibrates after three pairs and locks after five', () => {
  const s = fresh();
  recordNoisePair(s, { l1: 0, l2: 0.2 });
  recordNoisePair(s, { l1: 0, l2: 0.2 });
  assert.equal(s.noise.sigma, null);
  recordNoisePair(s, { l1: 0, l2: 0.2 });
  const expected = Math.sqrt((3 * 0.04) / 6);
  assert.ok(Math.abs(s.noise.sigma - expected) < 1e-12);
  recordNoisePair(s, { l1: 0, l2: 0.2 });
  recordNoisePair(s, { l1: 0, l2: 0.2 });
  assert.equal(s.noise.locked, true);
  const locked = s.noise.sigma;
  recordNoisePair(s, { l1: 0, l2: 100 });
  assert.equal(s.noise.sigma, locked);
});

/* ---------------- queue ---------------- */

test('claim respects optimistic version', () => {
  const s = fresh();
  enqueueProposal(s, { agentId: 'exp-1', proposal: { id: 'p1' } });
  const c = claimExperiment(s, { agentId: 'exp-1', expectedVersion: 1 });
  assert.equal(c.item.id, 'p1');
  assert.equal(c.version, 2);
  assert.throws(() => claimExperiment(s, { agentId: 'exp-1', expectedVersion: 1 }), Error);
});

test('claim returns null on empty queue', () => {
  const s = fresh();
  assert.equal(claimExperiment(s, { agentId: 'exp-1', expectedVersion: 0 }), null);
});

test('claim skips already claimed items', () => {
  const s = fresh();
  enqueueProposal(s, { agentId: 'exp-1', proposal: { id: 'p1' } });
  enqueueProposal(s, { agentId: 'exp-1', proposal: { id: 'p2' } });
  const c1 = claimExperiment(s, { agentId: 'exp-1', expectedVersion: 2 });
  assert.equal(c1.item.id, 'p1');
  const c2 = claimExperiment(s, { agentId: 'exp-1', expectedVersion: 3 });
  assert.equal(c2.item.id, 'p2');
  assert.equal(claimExperiment(s, { agentId: 'exp-1', expectedVersion: 4 }), null);
});

test('release requires holding the claim', () => {
  const s = fresh();
  enqueueProposal(s, { agentId: 'exp-1', proposal: { id: 'p1' } });
  claimExperiment(s, { agentId: 'exp-1', expectedVersion: 1 });
  assert.throws(() => releaseClaim(s, { agentId: 'exp-1', itemId: 'p2' }), Error);
  releaseClaim(s, { agentId: 'exp-1', itemId: 'p1' });
  assert.equal(s.queues.get('exp-1').claims.size, 0);
});

test('duplicate proposal id rejected', () => {
  const s = fresh();
  enqueueProposal(s, { agentId: 'exp-1', proposal: { id: 'p1' } });
  assert.throws(() => enqueueProposal(s, { agentId: 'exp-1', proposal: { id: 'p1' } }), Error);
});

/* ---------------- rotation ---------------- */

test('round-robin rotation wraps deterministically', () => {
  const s = fresh();
  assert.equal(nextAgent(s, null), 'analyst-a');
  assert.equal(nextAgent(s, 'analyst-a'), 'analyst-b');
  assert.equal(nextAgent(s, 'analyst-b'), 'exp-1');
  assert.equal(nextAgent(s, 'exp-1'), 'exp-2');
  assert.equal(nextAgent(s, 'exp-2'), 'analyst-a');
  assert.throws(() => nextAgent(s, 'ghost'), Error);
});

/* ---------------- runtime check ---------------- */

/* ---------------- protocol actions written back into the shared state ---------------- */

function formAnalystTeam(state) {
  const trigger = postDiscussionTrigger(state, { agentId: 'analyst-a', reason: 'cold' });
  castDiscussionVote(state, { agentId: 'analyst-a', vote: 'DISCUSS-DONE', threadId: trigger.id });
  castDiscussionVote(state, { agentId: 'analyst-b', vote: 'DISCUSS-DONE', threadId: trigger.id });
  writeRoster(state, {
    agentId: 'analyst-b',
    threadId: trigger.id,
    proposals: [
      { teamId: 'T1', direction: 'arch', members: ['analyst-a', 'exp-1'] },
      { teamId: 'T2', direction: 'sched', members: ['analyst-b', 'exp-2'] },
    ],
  });
  return trigger;
}

test('parseProtocol reads protocol lines and ignores prose', () => {
  const actions = parseProtocol(
    'thinking out loud first\n[RESULT] metric=0.41 delta=0.03 seed=11 axis=arch\n[NOT-A-KIND] x=1\n[DISCUSS-DONE]\n',
  );
  assert.equal(actions.length, 2);
  assert.equal(actions[0].kind, 'RESULT');
  assert.equal(actions[0].fields.metric, '0.41');
  assert.equal(actions[0].fields.seed, '11');
  assert.equal(actions[0].fields.axis, 'arch');
  assert.equal(actions[1].kind, 'DISCUSS-DONE');
  assert.deepEqual(parseProtocol(''), []);
  assert.deepEqual(parseProtocol(undefined), []);
  assert.deepEqual(parseProtocol('no actions at all'), []);
});

test('a RESULT is recorded against the conservative noise floor', () => {
  const s = fresh();
  formRoster(s);
  const out = commitProtocolActions(s, {
    agentId: 'exp-1',
    text: '[RESULT] metric=0.41 delta=0.03 seed=11 axis=arch',
  });
  assert.equal(out.rejected.length, 0, JSON.stringify(out.rejected));
  assert.equal(s.experimentLog.length, 1);
  const entry = s.experimentLog[0];
  assert.equal(entry.agentId, 'exp-1');
  assert.equal(entry.teamId, 'T1');
  assert.equal(entry.metric, 0.41);
  assert.equal(entry.delta, 0.03);
  assert.equal(entry.seed, 11);
  assert.equal(entry.promoted, false);
  assert.equal(s.champion, null);
  assert.equal(out.committed[0].gate, 'reject');
  assert.ok(s.forum.some((post) => post.kind === 'RESULT' && post.author === 'exp-1'));
});

test('a RESULT promotes only above the calibrated noise floor', () => {
  const s = fresh();
  formRoster(s);
  for (let i = 0; i < 5; i += 1) recordNoisePair(s, { l1: 0.5, l2: 0.5 });
  assert.equal(s.noise.locked, true);
  assert.equal(effectiveSigma(s), 0);
  const out = commitProtocolActions(s, {
    agentId: 'exp-1',
    text: '[RESULT] metric=0.60 delta=0.10 seed=3 axis=arch',
  });
  assert.equal(out.rejected.length, 0, JSON.stringify(out.rejected));
  assert.equal(s.experimentLog[0].promoted, true);
  assert.deepEqual(s.champion, { teamId: 'T1', axis: 'arch', metric: 0.6, seed: 3 });
  const next = commitProtocolActions(s, { agentId: 'exp-1', text: '[RESULT] metric=0.58 seed=4' });
  assert.equal(next.rejected.length, 0, JSON.stringify(next.rejected));
  assert.equal(s.experimentLog[1].delta, 0.58 - 0.6);
  assert.equal(s.experimentLog[1].axis, 'arch');
});

test('a RESULT that does not clear the noise floor asks for a confirmation run', () => {
  const s = fresh();
  formRoster(s);
  for (const pair of [[0.1, 0.2], [0.2, 0.1], [0.15, 0.25]]) recordNoisePair(s, { l1: pair[0], l2: pair[1] });
  const sigma = effectiveSigma(s);
  assert.ok(sigma > 0 && sigma < 0.1, `sigma must be calibrated, got ${sigma}`);
  const out = commitProtocolActions(s, { agentId: 'exp-1', text: `[RESULT] metric=0.5 delta=${sigma} seed=7 axis=arch` });
  assert.equal(out.rejected.length, 0, JSON.stringify(out.rejected));
  assert.equal(out.committed[0].gate, 'confirm');
  assert.equal(s.experimentLog[0].promoted, false);
  assert.ok(s.forum.some((post) => post.kind === 'CONFIRM-REQUEST'));
  const queue = s.queues.get('exp-1');
  assert.ok(queue.items.length >= 1, 'the confirmation run must be queued for the experiment agent');
  assert.match(queue.items[0].note, /confirm/);
});

test('impossible actions are rejected and recorded instead of thrown', () => {
  const s = fresh();
  formRoster(s);
  const out = commitProtocolActions(s, {
    agentId: 'exp-1',
    text: '[RESULT] metric=not-a-number\n[PROPOSAL] axis=arch',
  });
  assert.equal(out.rejected.length, 2);
  assert.match(out.rejected[0].reason, /metric/);
  assert.match(out.rejected[1].reason, /analyst/);
  assert.equal(s.experimentLog.length, 0);
  assert.equal(s.protocolErrors.length, 1);
  assert.equal(s.protocolErrors[0].rejected.length, 2);
  assert.equal(s.protocolErrors[0].agentId, 'exp-1');
});

test('an analyst proposal enqueues work for the team experiment agent', () => {
  const s = fresh();
  formAnalystTeam(s);
  const out = commitProtocolActions(s, { agentId: 'analyst-a', text: '[PROPOSAL] axis=throughput note=try batching' });
  assert.equal(out.rejected.length, 0, JSON.stringify(out.rejected));
  const queue = s.queues.get('exp-1');
  assert.equal(queue.items.length, 1);
  assert.equal(queue.items[0].axis, 'throughput');
  assert.equal(queue.items[0].teamId, 'T1');
  assert.equal(s.queues.get('exp-2').items.length, 0, 'a proposal must stay inside its team');
  assert.ok(s.forum.some((post) => post.kind === 'PROPOSAL'));
  const duplicate = commitProtocolActions(s, { agentId: 'analyst-a', text: '[PROPOSAL] axis=throughput' });
  assert.equal(duplicate.rejected.length, 1, 'the same axis must not be queued twice inside one team');
  assert.match(duplicate.rejected[0].reason, /already queued/);
  const otherTeam = commitProtocolActions(s, { agentId: 'analyst-b', text: '[PROPOSAL] axis=throughput' });
  assert.equal(otherTeam.rejected.length, 0, 'another team may explore the same axis');
  assert.equal(s.queues.get('exp-2').items[0].axis, 'throughput');
});

test('the ambition quota caps open proposals per experiment agent', () => {
  const s = fresh();
  formAnalystTeam(s);
  for (const axis of ['a1', 'a2', 'a3']) {
    const out = commitProtocolActions(s, { agentId: 'analyst-a', text: `[PROPOSAL] axis=${axis}` });
    assert.equal(out.rejected.length, 0, JSON.stringify(out.rejected));
  }
  assert.equal(s.queues.get('exp-1').items.length, 3);
  const over = commitProtocolActions(s, { agentId: 'analyst-a', text: '[PROPOSAL] axis=a4' });
  assert.equal(over.rejected.length, 1);
  assert.match(over.rejected[0].reason, /ambition quota/);
  assert.equal(s.queues.get('exp-1').items.length, 3);
});

test('a dead end blocks new proposals on that axis', () => {
  const s = fresh();
  formAnalystTeam(s);
  const out = commitProtocolActions(s, {
    agentId: 'analyst-a',
    text: '[DEAD-END] axis=lookup note=no headroom\n[PROPOSAL] axis=lookup',
  });
  assert.equal(out.committed[0].kind, 'DEAD-END');
  assert.equal(out.rejected.length, 1);
  assert.match(out.rejected[0].reason, /dead end/);
  assert.equal(s.deadEnds.size, 1);
  assert.equal(s.queues.get('exp-1').items.length, 0);
});

test('a ROSTER action needs a majority vote and commits after the votes of the same reply', () => {
  const s = fresh();
  postDiscussionTrigger(s, { agentId: 'analyst-a', reason: 'cold' });
  const early = commitProtocolActions(s, { agentId: 'analyst-b', text: '[ROSTER] team=T1 direction=arch members=exp-1' });
  assert.equal(early.rejected.length, 1);
  assert.match(early.rejected[0].reason, /majority/);
  assert.equal(s.roster.size, 0);
  const combined = commitProtocolActions(s, {
    agentId: 'analyst-b',
    text: '[DISCUSS-DONE]\n[ROSTER] team=T1 direction=arch members=exp-1',
  });
  assert.equal(combined.rejected.length, 0, JSON.stringify(combined.rejected));
  assert.equal(s.roster.size, 1);
  assert.deepEqual([...s.roster.get('T1').members], ['exp-1']);
  const roster = combined.committed.find((action) => action.kind === 'ROSTER');
  assert.ok(roster, 'the roster action must be committed');
  assert.deepEqual(roster.teams, ['T1']);
  assert.equal(roster.tally.done, 1);
});

test('planHeartbeatDispatch stops an experiment wake with nothing claimable', () => {
  const s = fresh();
  formRoster(s);
  const dispatch = planHeartbeatDispatch(s, 'exp-1', 'normal');
  assert.equal(dispatch.action, 'stop');
  assert.equal(dispatch.claimed, null);
  assert.match(dispatch.reason, /no claimable experiment/);
  assert.equal(s.queues.get('exp-1').version, 0);
  assert.equal(s.forum.some((post) => post.kind === 'CLAIM'), false);
});

test('planHeartbeatDispatch claims work with the queue version and marks the result pending', () => {
  const s = fresh();
  formAnalystTeam(s);
  enqueueProposal(s, { agentId: 'exp-1', proposal: { id: 'p1', axis: 'arch', teamId: 'T1' } });
  const version = s.queues.get('exp-1').version;
  const dispatch = planHeartbeatDispatch(s, 'exp-1', 'normal');
  assert.equal(dispatch.action, 'run-experiment');
  assert.equal(dispatch.claimed, 'p1');
  assert.equal(dispatch.version, version + 1);
  assert.equal(s.queues.get('exp-1').claims.get('p1'), 'exp-1');
  assert.ok(s.forum.some((post) => post.kind === 'CLAIM'));
  assert.ok(s.forum.some((post) => post.kind === 'RESULT-PENDING'));
  assert.equal(decideBranch(s, 'exp-1'), 'resume-result');
  assert.equal(planHeartbeatDispatch(s, 'exp-1', 'resume-result').action, 'wake');
  assert.equal(planHeartbeatDispatch(s, 'analyst-a', 'normal').action, 'wake');
  assert.equal(planHeartbeatDispatch(s, 'analyst-a', 'discussion').action, 'wake');
  assert.equal(planHeartbeatDispatch(s, 'exp-1', 'no-team').action, 'stop');
});

test('a RESULT releases the claim and resolves the pending marker', () => {
  const s = fresh();
  formAnalystTeam(s);
  enqueueProposal(s, { agentId: 'exp-1', proposal: { id: 'p1', axis: 'arch', teamId: 'T1' } });
  assert.equal(planHeartbeatDispatch(s, 'exp-1', 'normal').action, 'run-experiment');
  const out = commitProtocolActions(s, {
    agentId: 'exp-1',
    text: '[RESULT] metric=0.55 delta=0.02 seed=5 axis=arch',
  });
  assert.equal(out.rejected.length, 0, JSON.stringify(out.rejected));
  assert.equal(s.queues.get('exp-1').claims.size, 0, 'the result must release the claim');
  assert.equal(decideBranch(s, 'exp-1'), 'normal', 'the pending marker must be resolved');
  assert.equal(s.forum.some((post) => post.kind === 'RESULT-PENDING'), false);
});

test('describeSharedState reports the host-visible scheduler snapshot', () => {
  const s = fresh();
  formAnalystTeam(s);
  const snapshot = describeSharedState(s);
  assert.equal(snapshot.agents.length, 4);
  assert.deepEqual(snapshot.roster.map((team) => team.teamId), ['T1', 'T2']);
  assert.deepEqual(snapshot.roster[0].members, ['analyst-a', 'exp-1']);
  assert.equal(snapshot.discussion, null);
  assert.equal(snapshot.champion, null);
  assert.equal(snapshot.queues.length, 4);
  assert.equal(snapshot.lastDispatch, null);
  assert.equal(snapshot.noise.effectiveSigma, effectiveSigma(s));
  const brief = analystBrief(s, 'T1');
  assert.equal(brief.coverage, 0);
  assert.equal(brief.quota, 3);
  assert.deepEqual(brief.deadEnds, []);
  assert.deepEqual(brief.pendingPerAgent, [{ agentId: 'exp-1', pending: 0 }]);
});

const HEARTBEAT_MESSAGE = (id, text) => ({
  id,
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: 'user' },
});

/**
 * Real-ctx self check: the installed entry must behave as a genuine DSH
 * AgentFactory. It creates an agent through the host registry, drives a real
 * heartbeat turn with no model route (the profile default), exercises the inbox
 * contract and tears the agent down again.
 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.ok(ctx && typeof ctx === 'object', 'a real DSH context is required');
  assert.equal(typeof rootUuid, 'function', 'crypto.randomUUID must be available');
  if (role !== undefined) {
    assert.equal(role, 'orchestration', 'entry role must be orchestration');
  }
  assert.equal(typeof ctx.agents?.create, 'function', 'ctx.agents.create must exist');
  assert.equal(typeof ctx.agents?.get, 'function', 'ctx.agents.get must exist');
  assert.equal(typeof ctx.agents?.resume, 'function', 'ctx.agents.resume must exist');
  assert.equal(typeof ctx.sessions?.prepare, 'function', 'ctx.sessions.prepare must exist');
  assert.equal(typeof ctx.on, 'function', 'ctx.on must exist for session event observation');

  // The scheduler must be reachable from the host context. An AgentFactory alone
  // keeps the shared state in a closure no other fiber can inspect or drive.
  const scheduler = typeof ctx.reflect?.get === 'function' ? ctx.reflect.get('autoscientists') : undefined;
  assert.ok(scheduler, 'the heartbeat scheduler must be published as the "autoscientists" service');
  assert.ok(scheduler.sharedState && typeof scheduler.sharedState === 'object', 'the scheduler must expose its shared state');
  assert.ok(scheduler.sharedState.roster instanceof Map, 'the shared state must carry a roster Map');
  assert.ok(scheduler.sharedState.agentRoles instanceof Map, 'the shared state must carry an agentRoles Map');
  assert.ok(scheduler.sharedState.queues instanceof Map, 'the shared state must carry per-agent queues');
  assert.equal(typeof scheduler.describe, 'function', 'the scheduler must describe its shared state');
  const snapshot = scheduler.describe();
  assert.equal(Array.isArray(snapshot.roster), true, 'the snapshot must report the roster');
  assert.equal(Array.isArray(snapshot.queues), true, 'the snapshot must report the queues');
  assert.equal(Array.isArray(snapshot.forum), true, 'the snapshot must report the forum');

  const sessionId = `self-check-${rootUuid()}`;
  const events = [];
  const stop = ctx.on(
    'session/event',
    (session, event) => {
      if (session && session.id === sessionId) events.push(event);
    },
    { global: true },
  );

  let handle;
  try {
    handle = await ctx.agents.create({ sessionId, meta: { cwd: process.cwd() } });
    assert.ok(handle && handle.agent, 'ctx.agents.create must resolve to a handle with .agent');
    const agent = handle.agent;

    // The SDK surface a real host agent exposes.
    for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
      assert.equal(typeof agent[method], 'function', `agent.${method} must be a function`);
    }
    for (const member of ['ctx', 'options', 'model', 'inbox']) {
      assert.ok(agent[member] && typeof agent[member] === 'object', `agent.${member} must be an object`);
    }
    assert.equal(agent.session?.id, sessionId, 'the agent must own the requested live session');
    assert.equal(agent.id, sessionId, 'the agent id must be its session id');
    assert.equal(typeof agent.session.append, 'function', 'agent.session must be a live DSH session');
    assert.ok(
      typeof agent.session.header.cwd === 'string' && agent.session.header.cwd.length > 0,
      'agent.session.header.cwd must be materialized',
    );
    assert.equal(ctx.agents.get(sessionId), agent, 'the agent must be published in the host registry');
    assert.equal(agent.status, 'idle', 'a freshly created heartbeat agent is idle');
    assert.equal(Array.isArray(agent.inbox), true, 'agent.inbox must be a real array');
    assert.equal(Array.isArray(agent.inbox.nextTurn), true, 'agent.inbox.nextTurn must be an array');
    assert.equal(Array.isArray(agent.inbox.nextStep), true, 'agent.inbox.nextStep must be an array');
    assert.equal(agent.model.current(), undefined, 'no model route is configured for a bare heartbeat agent');

    // Inbox contract inside a maintenance window (deterministic: no wake).
    const maintained = await agent.runMaintenance(async (signal) => {
      assert.equal(signal.aborted, false, 'maintenance must receive an unaborted signal');
      agent.followup(HEARTBEAT_MESSAGE('maintenance-turn', 'queued turn input'));
      agent.steer(HEARTBEAT_MESSAGE('maintenance-step', 'queued step input'));
      assert.equal(agent.inbox.nextTurn.length, 1, 'followup must queue next-turn input');
      assert.equal(agent.inbox.nextStep.length, 1, 'steer must queue next-step input');
      let nested;
      try { await agent.runMaintenance(async () => 'nested') } catch (error) { nested = error }
      assert.match(String(nested?.message ?? nested), /idle phase/, 'a nested maintenance must be refused while the agent is not idle');
      agent.cancel({ kind: 'user' });
      return 'maintained';
    });
    assert.equal(maintained, 'maintained', 'runMaintenance must report its own completion');
    assert.equal(agent.inbox.nextTurn.length + agent.inbox.nextStep.length, 0, 'cancel must drop queued input');
    await agent.whenIdle();
    assert.equal(agent.status, 'idle', 'cancelled maintenance must converge to idle');

    // The inbox array carries queue methods; removing and splicing must operate
    // on the payload and must never re-enter the queue API instead of
    // Array.prototype.splice.
    agent.followup(HEARTBEAT_MESSAGE('removed-wake', 'wake input that is removed again'));
    assert.equal(agent.inbox.nextTurn.length, 1, 'followup must queue the wake input');
    assert.equal(agent.inbox.remove('removed-wake'), true, 'inbox.remove must drop a queued next-turn message');
    assert.equal(agent.inbox.nextTurn.length, 0, 'the removed wake input must be gone');
    assert.equal(agent.inbox.remove('removed-wake'), false, 'inbox.remove must report an unknown message id');
    agent.steer(HEARTBEAT_MESSAGE('spliced-step', 'step input that is spliced out'));
    const spliced = agent.inbox.splice('next-step', 0, 1);
    assert.equal(spliced.length, 1, 'inbox.splice must return the removed step input');
    assert.equal(agent.inbox.nextStep.length, 0, 'inbox.splice must empty the step queue');
    await agent.whenIdle();
    assert.equal(agent.status, 'idle', 'a wake whose input was removed must still settle');

    // Step input is drained together with turn input into the same real turn.
    const beforeDrain = events.length;
    agent.steer(HEARTBEAT_MESSAGE('drain-step', 'step input for the wake'));
    await agent.followup(HEARTBEAT_MESSAGE('drain-turn', 'turn input for the wake'));
    await agent.whenIdle();
    const drainEvents = events.slice(beforeDrain);
    assert.equal(
      drainEvents.filter((event) => event.type === 'user/message').length,
      2,
      'both the queued step input and the queued turn input must reach the session surface',
    );
    assert.equal(agent.inbox.nextTurn.length + agent.inbox.nextStep.length, 0, 'the queues must drain empty');
    assert.equal(agent.status, 'idle', 'the drained wake must converge to idle');

    // A heartbeat wake opens and settles a real DSH turn. Without a model route
    // the scheduler settles the turn without issuing a model request.
    const before = events.length;
    await agent.followup(HEARTBEAT_MESSAGE('heartbeat-wake', 'heartbeat'));
    await agent.whenIdle();
    const turnEvents = events.slice(before);
    const starts = turnEvents.filter((event) => event.type === 'turn/start');
    const ends = turnEvents.filter((event) => event.type === 'turn/end');
    assert.equal(starts.length, 1, 'a heartbeat wake must open exactly one turn');
    assert.equal(ends.length, 1, 'a heartbeat wake must settle its turn');
    assert.equal(ends[0].data.reason.kind, 'completed', 'the heartbeat turn must complete');
    assert.equal(
      turnEvents.some((event) => event.type === 'user/message'),
      true,
      'the heartbeat input must be recorded on the session surface',
    );
    assert.equal(
      turnEvents.some((event) => event.type === 'assistant/message'),
      false,
      'a wake without a model route must not fabricate an assistant message',
    );
    assert.equal(agent.status, 'idle', 'the heartbeat wake must converge to idle');

    // A model-routed wake must log the native request epoch: hosts fold
    // `request/header`/`request/context` to attribute a turn to its model and
    // tool surface, and the reply must be committed inside its own step.
    const provider = `self-check-${rootUuid()}`;
    // The real llm service validates every registered adapter: routes need
    // `providerInfo`/`providerRetryPolicy`, and one dispatch needs
    // `prepareCall(...).stream(...)` bound to the exact model it resolved.
    const scripted = async function* (request) {
      assert.equal(request.provider, provider, 'the routed request must carry the registered provider');
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: 'SELF-ACK' };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'SELF-ACK' } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    };
    const adapter = {
      providerInfo: (id) => ({ id, name: id }),
      // `undefined` selects the service's default retry policy for the route.
      providerRetryPolicy: () => undefined,
      async prepareCall(id, model) {
        return { model: { provider: id, id: model, name: model }, stream: (options) => scripted(options) };
      },
      stream: (options) => scripted(options),
    };
    const registration = ctx.llm.registerAdapter([provider], adapter);
    let routed;
    try {
      const routedId = `self-routed-${rootUuid()}`;
      const routedEvents = [];
      const stopRouted = ctx.on(
        'session/event',
        (session, event) => {
          if (session && session.id === routedId) routedEvents.push(event);
        },
        { global: true },
      );
      try {
        routed = await ctx.agents.create({
          sessionId: routedId,
          meta: { cwd: process.cwd() },
          agentOptions: { provider, model: 'deterministic-self', maxTokens: 1024 },
        });
        await routed.agent.followup(HEARTBEAT_MESSAGE('routed-wake', 'heartbeat'));
        await routed.agent.whenIdle();
        const headers = routedEvents.filter((event) => event.type === 'request/header');
        assert.equal(headers.length, 1, 'the first routed wake must log exactly one native request header');
        assert.equal(headers[0].data.reason, 'initial', 'the first header of a loop instance is initial');
        assert.equal(headers[0].data.header.config.provider, provider, 'the header must name the resolved provider');
        assert.equal(headers[0].data.header.config.model, 'deterministic-self', 'the header must name the resolved model');
        assert.equal(headers[0].data.header.config.maxTokens, 1024, 'the header must carry the resolved controls');
        const contexts = routedEvents.filter((event) => event.type === 'request/context');
        assert.equal(contexts.length, 1, 'a routed wake must log its resolved route context');
        assert.deepEqual(
          { provider: contexts[0].data.provider, model: contexts[0].data.model },
          { provider, model: 'deterministic-self' },
          'the route context must name the model the request used',
        );
        const assistant = routedEvents.find((event) => event.type === 'assistant/message');
        const stepEnd = routedEvents.find((event) => event.type === 'step/end');
        assert.ok(assistant, 'a routed wake must commit the model reply');
        assert.ok(stepEnd && assistant.seq < stepEnd.seq, 'the reply must be committed inside the step that requested it');
        assert.deepEqual(
          { kind: assistant.data.message.source?.kind, provider: assistant.data.message.source?.provider, model: assistant.data.message.source?.model },
          { kind: 'model', provider, model: 'deterministic-self' },
          'the reply must carry a model source that a replayed session accepts',
        );

        // An unchanged route is not logged again; a new route is a header change.
        await routed.agent.followup(HEARTBEAT_MESSAGE('routed-wake-2', 'heartbeat'));
        await routed.agent.whenIdle();
        assert.equal(
          routedEvents.filter((event) => event.type === 'request/header').length,
          1,
          'an unchanged header must not be logged again',
        );
        routed.agent.model.select({ provider, model: 'deterministic-self-next' });
        await routed.agent.followup(HEARTBEAT_MESSAGE('routed-wake-3', 'heartbeat'));
        await routed.agent.whenIdle();
        const changed = routedEvents.filter((event) => event.type === 'request/header');
        assert.equal(changed.length, 2, 'a changed route must log a new native header');
        assert.equal(changed[1].data.reason, 'change', 'a changed header is a change');
        assert.equal(changed[1].data.header.config.model, 'deterministic-self-next', 'the new header must name the new model');
        assert.equal(
          routedEvents.filter((event) => event.type === 'request/context').length,
          2,
          'a changed route must log a new route context',
        );
      } finally {
        stopRouted?.();
        if (routed) await routed.dispose().catch(() => {});
        routed = null;
      }
    } finally {
      registration();
    }

    // Cancelling pending input keeps the queue when asked to.
    agent.followup(HEARTBEAT_MESSAGE('keep-me', 'kept input'));
    agent.cancel({ kind: 'user' }, { keepInbox: true });
    assert.equal(agent.inbox.nextTurn.length, 1, 'cancel({keepInbox:true}) must keep queued input');
    agent.cancel({ kind: 'user' });
    assert.equal(agent.inbox.nextTurn.length, 0, 'cancel() must clear queued input');
    await agent.whenIdle();

    // resume is rejected: the heartbeat scheduler persists no session state.
    await assert.rejects(
      () => ctx.agents.resume({ resumeSessionId: rootUuid() }),
      /cannot resume|resume/i,
      'ctx.agents.resume must reject',
    );

    // Identity conflicts are rejected instead of silently reusing a session.
    await assert.rejects(
      () => ctx.agents.create({ sessionId, meta: { cwd: process.cwd() } }),
      /already/i,
      'a duplicate agent id must be rejected',
    );

    await handle.dispose();
    handle = null;
    assert.equal(ctx.agents.get(sessionId), undefined, 'disposing the handle must unpublish the agent');
  } finally {
    stop?.();
    if (handle) {
      await handle.dispose().catch(() => {});
    }
  }
  // The install-stage contract probe passes no helpers, so the id is optional there.
  if (entryId !== undefined) assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entry id must be a nonempty string');
  return { ok: true, ...(entryId === undefined ? {} : { entryId }), ...(role === undefined ? {} : { role }) };
}

function rootUuid() {
  return globalThis.crypto.randomUUID();
}