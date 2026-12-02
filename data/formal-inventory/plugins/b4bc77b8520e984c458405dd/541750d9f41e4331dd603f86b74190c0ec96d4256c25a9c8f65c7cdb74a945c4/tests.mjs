// LOCKED: false
// LOCKED: false
// LOCKED: false
// LOCKED: false
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ACTIONS,
  DEFAULT_MAX_MODEL_CALLS,
  DEFAULT_ROLLOUTS,
  MctsController,
  apply,
  backpropagate,
  createNode,
  dedupTopK,
  majorityVote,
  name,
  selectBestChild,
  uctScore,
} from './index.mjs';

test('uctScore returns infinity for an unvisited child and finite values otherwise', () => {
  assert.equal(uctScore(0, 0, 10), Infinity);
  const score = uctScore(2, 4, 10);
  assert.ok(Number.isFinite(score));
  assert.equal(score, 0.5 + Math.sqrt(2) * Math.sqrt(Math.log(10) / 4));
});

test('selectBestChild prefers the highest UCT score', () => {
  const children = [
    { id: 'a', value: 0, visits: 1 },
    { id: 'b', value: 4, visits: 2 },
  ];
  assert.equal(selectBestChild(children, 3).id, 'b');
  assert.equal(selectBestChild([], 0), null);
});

test('createNode validates the fixed action sequence and starts empty', () => {
  const node = createNode({ action: 'retrieve' });
  assert.equal(node.action, 'retrieve');
  assert.equal(node.visits, 0);
  assert.equal(node.value, 0);
  assert.deepEqual(node.children, []);
  assert.throws(() => createNode({ action: 'invent' }), /unknown action/);
});

test('backpropagate updates the leaf and every ancestor', () => {
  const root = createNode({ action: 'retrieve' });
  const child = createNode({ action: 'analyze_molecule', parent: root });
  const leaf = createNode({ action: 'end', parent: child });
  backpropagate(leaf, 0.75);
  assert.deepEqual([leaf.visits, child.visits, root.visits], [1, 1, 1]);
  assert.ok(Math.abs(root.value - 0.75) < 1e-12);
});

test('majorityVote counts candidates and breaks ties deterministically', () => {
  const result = majorityVote(['protein-B', 'protein-A', 'protein-B', 'protein-C'], 2);
  assert.deepEqual(result, [
    { protein: 'protein-B', votes: 2 },
    { protein: 'protein-A', votes: 1 },
  ]);
  assert.throws(() => majorityVote([], -1), /non-negative integer/);
});

test('dedupTopK keeps first occurrence order across both retrieval lists', () => {
  assert.deepEqual(
    dedupTopK(['protein-A', 'protein-B'], ['protein-B', 'protein-C', 'protein-A']),
    ['protein-A', 'protein-B', 'protein-C'],
  );
});

test('MctsController executes rollouts and votes on terminal candidates', async () => {
  const seen = [];
  const controller = new MctsController({
    rollouts: 3,
    branching: 2,
    topN: 2,
    executor: async ({ action, index }) => {
      seen.push(action);
      return { action, index, protein: 'protein-A', absolute: 1 };
    },
    scorer: async leaf => (leaf.payload.protein === 'protein-A' ? 1 : 0),
  });
  const selected = await controller.run();
  assert.equal(controller.completedRollouts, 3);
  assert.equal(controller.lastRun.truncated, false);
  assert.deepEqual(selected, [{ protein: 'protein-A', votes: 3 }]);
  assert.ok(seen.includes('retrieve') === false);
  assert.ok(seen.includes('end'));
});

test('MctsController expands multiple distinct children before descending', async () => {
  const calls = [];
  const controller = new MctsController({
    rollouts: 1,
    branching: 2,
    topN: 1,
    executor: async ({ action, index }) => {
      calls.push(`${action}:${index}`);
      return { action, index, protein: index === 0 ? 'protein-A' : 'protein-B', absolute: index === 0 ? 1 : 0 };
    },
    scorer: async leaf => (leaf.payload.protein === 'protein-A' ? 1 : 0),
  });
  const selected = await controller.run();
  assert.deepEqual(
    calls,
    ['analyze_molecule:0', 'analyze_molecule:1', 'select_molecule:0', 'select_molecule:1', 'analyze_interaction:0', 'analyze_interaction:1', 'decide:0', 'end:0'],
  );
  assert.equal(selected[0].protein, 'protein-A');
});

test('MctsController rejects missing executor/scorer instead of faking services', () => {
  assert.throws(() => new MctsController({ scorer: () => 0 }), /executor must be a function/);
  assert.throws(() => new MctsController({ executor: () => ({}) }), /scorer must be a function/);
});

test('MctsController never votes for mid-tree answers or counts an unfinished rollout as complete', async () => {
  const controller = new MctsController({
    rollouts: 5,
    branching: 4,
    topN: 3,
    maxExecutions: 6,
    executor: async ({ action, index }) => ({
      action,
      index,
      protein: index % 2 === 0 ? 'protein-A' : 'protein-B',
      absolute: 1,
    }),
    scorer: () => 1,
  });
  const selected = await controller.run();
  assert.equal(controller.truncated, true);
  assert.equal(controller.executions, 6);
  assert.equal(controller.completedRollouts, 0);
  assert.equal(controller.lastRun.truncated, true);
  assert.equal(controller.lastRun.terminalCandidates, 0);
  assert.ok(controller.allCandidates.length > 0, 'mid-tree answers must still be retained as evidence');
  assert.deepEqual(selected, [], 'without a completed End answer there is no candidate to vote on');
  assert.equal(controller.lastRun.executions, controller.executions);
});

test('the declared defaults follow the paper 12-rollout budget inside the declared model-call budget', () => {
  assert.equal(DEFAULT_ROLLOUTS, 12, 'paper §3.2 runs 12 rollouts');
  // Worst case: the first walk expands four children for each of A2/A3/A4 plus
  // the single A5/A6 answers (14 calls); every later walk expands at most four
  // children of one node plus A5 and A6 (10 calls).
  assert.ok(DEFAULT_MAX_MODEL_CALLS >= 14 + 11 * 10,
    'the default model-call budget must cover a complete 12-rollout search, got ' + DEFAULT_MAX_MODEL_CALLS);
});

test('MctsController completes the paper 12-rollout plan inside the turn budget and votes only End answers', async () => {
  const calls = [];
  const controller = new MctsController({
    rollouts: DEFAULT_ROLLOUTS,
    branching: 4,
    topN: 3,
    maxExecutions: DEFAULT_MAX_MODEL_CALLS,
    executor: async ({ action, index }) => {
      calls.push({ action, index });
      return {
        action,
        index,
        protein: action === 'end' ? `end-${calls.length}` : `mid-${calls.length}`,
        absolute: 1,
      };
    },
    scorer: () => 0.5,
  });
  const selected = await controller.run();
  // Rollout 1: 14 calls (4+4+4+1+1). Rollouts 2..4: 10 calls each. The UCT
  // exploration term then spreads rollouts 5..12 over the still-unexpanded
  // selection children, six calls each (4 interaction + decide + End).
  assert.equal(controller.executions, 14 + 3 * 10 + 8 * 6, '12 rollouts cost 92 model-decided actions on the paper-shaped tree');
  assert.equal(controller.truncated, false);
  assert.equal(controller.completedRollouts, DEFAULT_ROLLOUTS);
  assert.equal(controller.lastRun.requestedRollouts, DEFAULT_ROLLOUTS);
  assert.equal(calls.filter(call => call.action === 'decide').length, DEFAULT_ROLLOUTS,
    'each rollout must reach a fresh decision action');
  assert.equal(calls.filter(call => call.action === 'end').length, DEFAULT_ROLLOUTS,
    'each rollout must stop at its own End node');
  assert.equal(selected.length, 3);
  for (const { protein, votes } of selected) {
    assert.match(protein, /^end-/, 'the vote must select End answers, not mid-tree candidates');
    assert.equal(votes, 1);
  }
  const analysis = calls.filter(call => call.action === 'analyze_molecule');
  assert.equal(analysis.length, 4, 'the root is expanded once into four distinct children');
  assert.deepEqual(analysis.map(call => call.index), [0, 1, 2, 3]);
});

test('MctsController reuses the tree and lets back-propagated terminal value pick the branch', async () => {
  const calls = [];
  const rootChildOf = node => {
    let cur = node;
    while (cur.parent && cur.parent.parent) cur = cur.parent;
    return cur;
  };
  const controller = new MctsController({
    rollouts: 3,
    branching: 2,
    topN: 1,
    executor: async ({ action, parent, index }) => {
      calls.push({ action, index, parentAction: parent?.payload?.action ?? null, parentIndex: parent?.payload?.index ?? null });
      return {
        action,
        index,
        protein: `${action}-${calls.length}`,
        // The root's first analysis child carries weight 1, the second 0.
        branchWeight: action === 'analyze_molecule' && parent?.parent === null ? (index === 0 ? 1 : 0) : undefined,
      };
    },
    scorer: leaf => rootChildOf(leaf).payload?.branchWeight ?? 0,
  });
  const selected = await controller.run();
  assert.equal(controller.completedRollouts, 3);
  // Rollout 2 must descend into the other unvisited root child (index 1) and
  // therefore expand its molecule-selection children, not re-expand the root.
  assert.equal(calls[8].action, 'select_molecule');
  assert.equal(calls[8].parentAction, 'analyze_molecule');
  assert.equal(calls[8].parentIndex, 1);
  // Rollout 3: every root child is visited, so UCT picks root child 0 (value 1
  // vs 0) and expands its still-unvisited selection child (index 1).
  assert.equal(calls[14].action, 'analyze_interaction');
  assert.equal(calls[14].parentAction, 'select_molecule');
  assert.equal(calls[14].parentIndex, 1);
  assert.ok(calls.every(call => call.action !== 'retrieve'), 'deterministic retrieval never consumes an action call');
  assert.equal(selected.length, 1);
  assert.match(selected[0].protein, /^end-/);
});

test('plugin declares the orchestration identity and the agent-loop replacement surface', () => {
  assert.equal(name, 'dsh-mcts-orchestrator');
  assert.equal(typeof apply, 'function');
  assert.equal(ACTIONS[0], 'retrieve');
  assert.equal(ACTIONS.at(-1), 'end');
});

// This function is the acceptance-facing runtime check. It must exercise the
// live profile services; it must never build a fake ctx or re-apply the plugin.
export async function runtimeCheck(ctx, assert) {
  const sessionId = `mcts-runtime-check-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const cwd = process.cwd();
  const handle = await ctx.agents.create({ sessionId, meta: { cwd } });
  const { agent } = handle;

  assert.equal(agent.id, sessionId);
  assert.equal(agent.session.id, sessionId);
  assert.equal(agent.session.header.cwd, cwd);
  assert.equal(ctx.agents.get(sessionId), agent);
  assert.equal(ctx.sessions.get(sessionId), agent.session);

  for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
    assert.equal(typeof agent[method], 'function', `agent.${method} must be a function`);
  }
  assert.ok(agent.ctx, 'agent.ctx must be present');
  assert.ok(agent.options, 'agent.options must be present');
  assert.ok(agent.model && typeof agent.model.current === 'function', 'agent.model must expose current()');
  assert.ok(agent.inbox && Array.isArray(agent.inbox.nextTurn) && Array.isArray(agent.inbox.nextStep), 'agent.inbox must expose both queues');

  let signalSeen;
  const maintenanceResult = await agent.runMaintenance(async signal => {
    signalSeen = signal;
    await new Promise(resolve => setTimeout(resolve, 5));
    return { marker: 'maintenance-result' };
  });
  assert.ok(signalSeen instanceof AbortSignal);
  assert.deepEqual(maintenanceResult, { marker: 'maintenance-result' });
  await agent.whenIdle();
  assert.equal(agent.status, 'idle');

  await handle.dispose();
  assert.equal(ctx.agents.get(sessionId), undefined);
  assert.equal(ctx.sessions.get(sessionId), undefined);
}