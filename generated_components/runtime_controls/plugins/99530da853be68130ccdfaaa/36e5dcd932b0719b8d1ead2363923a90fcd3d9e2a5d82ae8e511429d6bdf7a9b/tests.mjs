// LOCKED: false
import test from 'node:test';
import assert, { deepEqual } from 'node:assert';
import { getState, resetState, stepHeartbeat, consolidateRoster, createState, apply, name, inject, DEFAULTS } from './index.mjs';

const byId = (arr, k, v) => arr ? arr.findIndex(x => x[k] === v) : -1;

// helper to run n experiments for a team without triggering discussion (by keeping score improving)
function addImproving(S, team, n) {
  for (let i = 0; i < n; i++) {
    stepHeartbeat(S, { role: 'experiment', team, score: 1 + (S.champion.version + 1) * 0.01 }, {});
  }
}

// Deliberately small N to make the mechanism run cheaply
test('all ten no-improvements trigger discussion and reorganization', () => {
  const S = createState('task');
  S.roster = [{ team: 'A', direction: 'd', members: ['m1', 'm2'] }];
  S.phase = 'execution';
  for (let i = 0; i < 10; i++) stepHeartbeat(S, { role: 'experiment', team: 'A', score: -1 }, {});
  assert.equal(S.phase, 'discussion');
  assert.equal(S.discussionCount, 1);
  assert.equal(S.windou.A.length, 10);
  assert.ok(S.windou.A.every(w => w === false));
  // proposal requires affected team endorsement (A exists)
  stepHeartbeat(S, { role: 'analyst', kind: 'proposal', proposal: { kind: 'create', team: 'B', direction: 'new', members: ['m1'] } }, {});
  const prop = S.pendingProposals[0];
  consolidateRoster(S, {});
  assert.equal(S.roster.some(r => r.team === 'B'), false);
  assert.equal(S.phase, 'execution');
});

for (const p of [{ kind: 'merge', merge: ['A', 'B'], team: 'AB', direction: 'c' }, { kind: 'create', team: 'C', direction: 'c', members: ['m1'] }]) {
  test('valid ' + p.kind + ' with all endorsements mutates roster on consolidate', () => {
    const S = createState();
    S.roster = [{ team: 'A', direction: 'd', members: ['m1'] }, { team: 'B', direction: 'e', members: ['m2'] }];
    S.phase = 'discussion';
    const before = S.rosterVersion;
    stepHeartbeat(S, { role: 'analyst', kind: 'proposal', proposal: p }, {});
    const prop = S.pendingProposals[0];
    // endorse affected teams
    const aff = p.kind === 'merge' ? ['A', 'B'] : ['A'];
    for (const t of aff) stepHeartbeat(S, { role: 'analyst', kind: 'endorse', proposalId: prop.id, team: t }, {});
    consolidateRoster(S, {});
    assert.ok(S.rosterVersion > before);
    assert.equal(S.phase, 'execution');
  });
}

test('invalid proposal-kind proposals are ignored', () => {
  const S = createState();
  S.roster = [{ team: 'A', direction: 'd', members: ['m1'] }];
  S.phase = 'discussion';
  stepHeartbeat(S, { role: 'analyst', kind: 'proposal', proposal: { kind: 'invalid', team: 'A' } }, {});
  stepHeartbeat(S, { role: 'analyst', kind: 'endorse', proposalId: S.pendingProposals[0].id, team: 'A' }, {});
  consolidateRoster(S, {});
  assert.equal(S.roster.length, 1);
  assert.equal(S.phase, 'execution');
});

test('improving experiment resets sliding window prevention', () => {
  const S = createState();
  S.roster = [{ team: 'A', direction: 'd', members: ['m1'] }];
  S.phase = 'execution';
  for (let i = 0; i < 9; i++) stepHeartbeat(S, { role: 'experiment', team: 'A', score: -1 }, {});
  stepHeartbeat(S, { role: 'experiment', team: 'A', score: 2 }, {});
  assert.equal(S.phase, 'execution');
  for (let i = 0; i < 4; i++) stepHeartbeat(S, { role: 'experiment', team: 'A', score: -1 }, {});
  assert.equal(S.phase, 'execution');
});

test('analyst proposal queues into team quetue only during execution', () => {
  const S = createState();
  S.roster = [{ team: 'A', direction: 'd', members: ['m1'] }];
  S.phase = 'execution';
  S.queues.A = [];
  stepHeartbeat(S, { role: 'analyst', team: 'A', proposal: { direction: 'x' } }, {});
  assert.equal(S.queues.A.length, 1);
  assert.ok(S.queues.A[0].kind === 'change');
});

test('extra fields debanded on get', () => {
  const st = getState('__defalt__');
  assert.ok(st && typeof st === 'object');
  assert.ok('roster' in st);
  assert.equal(name, 'autoresearch-orchestration');
  assert.ok(Array.isArray(inject));
  assert.ok(DEFAULTS.N === 10);
});

test('positive', () => {
  const S = createState('optim');
  S.roster = [{ team: 'A', direction: 'd0', members: ['m1', 'm2'] }];
  S.phase = 'execution';
  for (let i = 0; i < 10; i++) stepHeartbeat(S, { role: 'experiment', team: 'A', score: 0.5 }, {});
  assert.equal(S.phase, 'discussion', 'should enter discussion after 10 unproductive experiments');
  assert.ok(S.discussionCount === 1);
  // reorganization: produce new team around productive direction with endorsement
  stepHeartbeat(S, { role: 'analyst', kind: 'proposal', proposal: { kind: 'create', team: 'B', direction: 'd1', members: ['m1'] } }, {});
  });

test('negative', () => {
  const S = createState('optim');
  S.roster = [{ team: 'A', direction: 'd0', members: ['m1', 'm2'] }];
  S.phase = 'execution';
  for (let i = 0; i < 5; i++) stepHeartbeat(S, { role: 'experiment', team: 'A', score: 0.5 + i * 0.1 }, {});
  assert.equal(S.phase, 'execution', 'improvements must not trigger discussion');
  assert.equal(S.champion.score, 0.9);
  // fixed-team baseline would keep execution; no reorganization happens
  assert.equal(S.discussionCount, 0);
});

// --- runtime check for real host ---
export async function runtimeCheck(ctx, assert) {
  const sid = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  const mkid = (p) => Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  const calls = (callsArr) => ctx.tools.execute({ calls: callsArr, signal: new AbortController().signal });
  const runTool = async (tool, args) => {
    const id = mkid();
    const batch = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: 'c-' + id, name: tool, arguments: JSON.stringify(args) }], signal: new AbortController().signal });
    const hit = batch.results.find(r => r.callId === 'c-' + id);
    assert.ok(hit);
    return hit.result;
  };
  try {
    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs) && defs.some(d => d.name === 'autoresearch_state'));
    const created = await runTool('autoresearch_network', { op: 'create', sessionId: sid, prompt: 'begin' });
    assert.equal(created.isError, false, created.error?.message);
    assert.equal(created.value.ok, true, JSON.stringify(created.value));
    // add a team and run unproductive experiments to trigger discussion
    const add = await runTool('autoresearch_state', { op: 'addTeam', sessionId: sid, team: 'A', direction: 'd0', members: ['m1'] });
    assert.equal(add.isError, false, add.error?.message);
    assert.equal(add.value.ok, true);
    let last;
    for (let i = 0; i < 10; i++) {
      last = await runTool('autoresearch_state', { op: 'experiment', sessionId: sid, team: 'A', score: -1 });
      assert.equal(last.isError, false, last.error?.message);
    }
    assert.equal(last.value.phase, 'discussion', 'host state must enter discussion after 10 unproductive experiments');
    // proposal + consolidate via tools
    const prop = await runTool('autoresearch_state', { op: 'propose', sessionId: sid, kind: 'create', team: 'B', direction: 'd1', members: ['m1'] });
    assert.equal(prop.value.ok, true, JSON.stringify(prop.value));
    const con = await runTool('autoresearch_state', { op: 'consolidate', sessionId: sid, team: undefined });
    assert.equal(con.isError, false, con.error?.message);
    assert.equal(con.value.phase, 'execution');
    // reset
    await runTool('autoresearch_state', { op: 'get', sessionId: sid });
  } finally {
    await runTool('autoresearch_network', { op: 'stop', sessionId: sid });
    resetState(sid);
  }
}
