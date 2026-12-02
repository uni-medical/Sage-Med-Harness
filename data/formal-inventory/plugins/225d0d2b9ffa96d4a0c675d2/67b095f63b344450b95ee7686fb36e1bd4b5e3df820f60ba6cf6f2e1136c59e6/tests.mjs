// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  name,
  inject,
  apply,
  STAGES,
  FIXED_EDGES,
  RECOVERY_LOOP,
  nextFixedStage,
  selectQualityGateRoute,
  planRecoveryActions,
  decideRecoveryStop,
  createSharedState,
  applyNodeResult,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'public-health-graph-orchestrator');
  assert.deepEqual(inject, ['agents', 'sessions', 'llm', 'tools']);
});

test('fixed edges form a linear six-stage pipeline', () => {
  assert.equal(STAGES.length, 6);
  assert.equal(FIXED_EDGES.length, 5);
  assert.equal(nextFixedStage('task_specification'), 'source_discovery');
  assert.equal(nextFixedStage('verification'), 'dataset_assembly');
  assert.equal(nextFixedStage('dataset_assembly'), null);
});

test('nextFixedStage rejects unknown stage', () => {
  assert.throws(() => nextFixedStage('nope'), TypeError);
});

test('recovery loop starts and ends at quality gate', () => {
  assert.equal(RECOVERY_LOOP[0], 'quality_gate');
  assert.equal(RECOVERY_LOOP[RECOVERY_LOOP.length - 1], 'quality_gate');
  assert.ok(RECOVERY_LOOP.includes('recovery_control'));
  assert.ok(RECOVERY_LOOP.includes('recovery_execution'));
});

test('quality gate routes to recovery when actions remain', () => {
  assert.equal(selectQualityGateRoute({ executableActions: 3 }), 'recovery_control');
});

test('quality gate routes to human review when enabled and condition met', () => {
  assert.equal(selectQualityGateRoute({ executableActions: 0, humanReviewEnabled: true, reviewConditionMet: true }), 'human_review');
});

test('quality gate routes to release when no actions and no review', () => {
  assert.equal(selectQualityGateRoute({ executableActions: 0 }), 'final_data_package');
  assert.equal(selectQualityGateRoute({ executableActions: 0, humanReviewEnabled: true, reviewConditionMet: false }), 'final_data_package');
});

test('quality gate rejects negative action count', () => {
  assert.throws(() => selectQualityGateRoute({ executableActions: -1 }), TypeError);
});

test('planRecoveryActions caps at maxActions', () => {
  const gaps = Array.from({ length: 12 }, (_, i) => ({ id: `g${i}`, kind: 'search', priority: i }));
  const plan = planRecoveryActions({ gaps, maxActions: 8 });
  assert.equal(plan.length, 8);
  assert.equal(plan[0].id, 'g11');
});

test('planRecoveryActions skips completed and exhausted actions', () => {
  const gaps = [
    { id: 'a', kind: 'search' },
    { id: 'b', kind: 'retrieval' },
    { id: 'c', kind: 'extraction' },
  ];
  const history = [
    { id: 'a', status: 'completed', attempts: 1 },
    { id: 'b', status: 'failed', attempts: 2 },
  ];
  const plan = planRecoveryActions({ gaps, history, maxActions: 8, maxAttempts: 2 });
  assert.deepEqual(plan.map((p) => p.id), ['c']);
});

test('planRecoveryActions respects remaining budget', () => {
  const gaps = Array.from({ length: 5 }, (_, i) => ({ id: `g${i}`, kind: 'search' }));
  const plan = planRecoveryActions({ gaps, budget: { remainingActions: 2 }, maxActions: 8 });
  assert.equal(plan.length, 2);
});

test('planRecoveryActions returns empty when budget is zero', () => {
  const gaps = [{ id: 'a', kind: 'search' }];
  assert.deepEqual(planRecoveryActions({ gaps, budget: { remainingActions: 0 } }), []);
});

test('planRecoveryActions ignores unknown action kinds', () => {
  const gaps = [{ id: 'a', kind: 'teleport' }, { id: 'b', kind: 'search' }];
  const plan = planRecoveryActions({ gaps });
  assert.deepEqual(plan.map((p) => p.id), ['b']);
});

test('decideRecoveryStop stops when requirements met', () => {
  assert.deepEqual(decideRecoveryStop({ requirementsMet: true, executableActions: 5 }), { continue: false, stopReason: 'requirements-met' });
});

test('decideRecoveryStop stops when no executable action remains', () => {
  assert.deepEqual(decideRecoveryStop({ executableActions: 0 }), { continue: false, stopReason: 'no-executable-action' });
});

test('decideRecoveryStop stops on budget exhaustion', () => {
  assert.deepEqual(decideRecoveryStop({ executableActions: 3, budgetExhausted: true }), { continue: false, stopReason: 'budget-exhausted' });
});

test('decideRecoveryStop stops on provider restriction', () => {
  assert.deepEqual(decideRecoveryStop({ executableActions: 3, providerRestricted: true }), { continue: false, stopReason: 'provider-restricted' });
});

test('decideRecoveryStop continues in adaptive mode', () => {
  assert.deepEqual(decideRecoveryStop({ executableActions: 3, round: 10 }), { continue: true, stopReason: null });
});

test('decideRecoveryStop enforces strict round limit', () => {
  assert.deepEqual(decideRecoveryStop({ mode: 'strict', executableActions: 3, round: 2 }), { continue: false, stopReason: 'round-limit' });
  assert.deepEqual(decideRecoveryStop({ mode: 'strict', executableActions: 3, round: 1 }), { continue: true, stopReason: null });
});

test('decideRecoveryStop rejects invalid mode', () => {
  assert.throws(() => decideRecoveryStop({ mode: 'turbo' }), TypeError);
});

test('shared state accumulates node results without mutation', () => {
  const s0 = createSharedState({ taskRequirements: { disease: 'x' } });
  const s1 = applyNodeResult(s0, 'source_discovery', { sources: [{ id: 's1' }] });
  const s2 = applyNodeResult(s1, 'evidence_acquisition', { documents: [{ id: 'd1' }], evidenceFragments: [{ id: 'e1' }] });
  assert.equal(s0.sources.length, 0);
  assert.equal(s2.sources.length, 1);
  assert.equal(s2.documents.length, 1);
  assert.equal(s2.evidenceFragments.length, 1);
  assert.equal(s2.taskRequirements.disease, 'x');
});

test('applyNodeResult ignores unknown keys', () => {
  const s0 = createSharedState();
  const s1 = applyNodeResult(s0, 'x', { evil: 'payload' });
  assert.equal('evil' in s1, false);
});

test('applyNodeResult rejects empty nodeId', () => {
  assert.throws(() => applyNodeResult(createSharedState(), '', {}), TypeError);
});

test('apply registers service on ctx', () => {
  const provided = {};
  const ctx = { provide: (k, v) => { provided[k] = v; } };
  const svc = apply(ctx, { maxRecoveryActionsPerPass: 3, mode: 'strict' });
  assert.equal(provided.publicHealthGraphOrchestrator, svc);
  assert.equal(svc.config.maxActions, 3);
  assert.equal(svc.config.mode, 'strict');
  const plan = svc.planRecoveryActions({ gaps: Array.from({ length: 5 }, (_, i) => ({ id: `g${i}`, kind: 'search' })) });
  assert.equal(plan.length, 3);
});

test('apply installs a replacing agent factory when the host services exist', async () => {
  const labels = [];
  let registered;
  const ctx = {
    provide() {},
    effect(factory, label) {
      labels.push(label);
      return factory();
    },
    agents: {
      setFactory(factory) {
        registered = factory;
        return () => {};
      },
    },
    sessions: { prepare() {} },
    llm: { stream() {} },
    tools: { execute() {} },
  };
  apply(ctx);
  assert.equal(typeof registered?.createAgent, 'function');
  assert.equal(typeof registered?.resume, 'function');
  assert.ok(labels.some((label) => label.includes('setFactory')));
  await assert.rejects(() => registered.createAgent({}, {}), TypeError);
});

test('apply stays service-only on a ctx without agent services', () => {
  const ctx = { provide() {} };
  const svc = apply(ctx);
  assert.equal(svc.config.maxActions, 8);
  assert.equal(typeof svc.planRecoveryActions, 'function');
});

test('apply fails loudly when agent services are incomplete', () => {
  const ctx = { provide() {}, effect() {}, agents: { setFactory() {} }, sessions: {}, llm: {}, tools: {} };
  assert.throws(() => apply(ctx), /dsh-agent-loop/);
});

// ---------------------------------------------------------------------------
// Runtime check against a real DSH profile
// ---------------------------------------------------------------------------

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  // The native contract phase drives this same function without a role, so the
  // declaration is only asserted when the independent phase supplies it.
  assert.ok(role === undefined || role === 'orchestration', `role must stay orchestration, got ${role}`);
  assert.ok(ctx, 'ctx is required');

  // The service must be registered by the plugin under its unique name.
  const svc = ctx.publicHealthGraphOrchestrator;
  assert.ok(svc, 'publicHealthGraphOrchestrator service must be provided');

  // Real behaviour: fixed pipeline traversal.
  assert.equal(svc.nextFixedStage('task_specification'), 'source_discovery');
  assert.equal(svc.nextFixedStage('dataset_assembly'), null);

  // Real behaviour: quality gate routing differs from a naive always-release.
  assert.equal(svc.selectQualityGateRoute({ executableActions: 2 }), 'recovery_control');
  assert.equal(svc.selectQualityGateRoute({ executableActions: 0 }), 'final_data_package');

  // Real behaviour: bounded recovery planning.
  const gaps = Array.from({ length: 10 }, (_, i) => ({ id: `gap-${i}`, kind: 'search', priority: i }));
  const plan = svc.planRecoveryActions({ gaps });
  assert.equal(plan.length, 8);
  assert.equal(plan[0].id, 'gap-9');

  // Rejection path: invalid input must throw.
  let threw = false;
  try {
    svc.nextFixedStage('not-a-stage');
  } catch (err) {
    threw = err instanceof TypeError;
  }
  assert.equal(threw, true, 'unknown stage must be rejected');

  // Rejection path: negative action count must throw.
  threw = false;
  try {
    svc.selectQualityGateRoute({ executableActions: -3 });
  } catch (err) {
    threw = err instanceof TypeError;
  }
  assert.equal(threw, true, 'negative executableActions must be rejected');

  // Shared state must be usable with a real session-shaped object.
  const state = svc.createSharedState({ taskRequirements: { disease: 'measles' } });
  const next = svc.applyNodeResult(state, 'source_discovery', { sources: [{ id: 's1' }] });
  assert.equal(next.sources.length, 1);
  assert.equal(state.sources.length, 0);

  // This Entry declares `replaces: @deepseek-ai/dsh-agent-loop`, so the native
  // registry must expose a factory installed by this plugin and hand out an
  // Agent with the full native surface. No message is queued, so creating the
  // Agent must not reach the model adapter.
  assert.ok(ctx.agents, 'native ctx.agents must remain available');
  assert.equal(typeof ctx.agents.create, 'function');
  const handle = await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd: process.cwd() } });
  assert.equal(typeof handle.dispose, 'function');
  assert.equal(handle.agent.session.id, handle.agent.id);
  for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
    assert.equal(typeof handle.agent[method], 'function', `agent.${method} must be provided by the replacing factory`);
  }
  assert.ok(Array.isArray(handle.agent.inbox.nextTurn));
  assert.ok(Array.isArray(handle.agent.inbox.nextStep));
  await handle.dispose();
  assert.ok(ctx.sessions.get(handle.agent.id), 'the disposed session must stay readable for replay');
  assert.equal(ctx.agents.get(handle.agent.id), undefined, 'disposal must unregister the agent');
}
