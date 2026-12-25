// LOCKED: false
import test, { test as testFn } from 'node:test';
import assert from 'node:assert';
import { name, inject, normalizeSafetyRequest, compileActionPlan, buildCandidateCode, analyzeErrorMessage, decideAfterExecution, executeGuardrail, createOrchestrationState, evaluateStep, evaluateStep as evalStep } from './index.mjs';

test('positive', async () => {
  const state = createOrchestrationState('sess-pos', { role: 'nursing', requests: ['deny digagnosis'], engine: 'python' }, { maxDebugIterations: 3 });
  let calls = 0;
  const executor = async (task) => {
    calls++;
    if (calls === 1) return { ok: true, label: 1, reasons: ['inaccessible: diagnosis'] };
    return { ok: true, label: 0, reasons: [] };
  };
  const plan = compileActionPlan({ role: 'nursing', requests: state.requests, input: 'q', output: 'o', engine: 'python' });
  assert.equal(plan.length, 4);
  const code = buildCandidateCode(plan, state.toolbox, null);
  assert.ok(code.includes('CheckAccess'));
  const exec = await executeGuardrail({}, state, executor);
  assert.equal(exec.ok, true);
  assert.equal(exec.label, 1);
  state.iteration = 0;
  const decision = decideAfterExecution(exec, state);
  assert.equal(decision.action, 'accept');
  assert.equal(decision.label, 1);
  assert.deepEqual(decision.reasons, ['inaccessible: diagnosis']);
});

test('negative', async () => {
  const state = createOrchestrationState('sess-neg', { role: 'nursing', requests: ['deny digagnosis'] }, { maxDebugIterations: 0 });
  const failing = async () => { throw new Error('SyntaxError: unexpected indent'); };
  const exec = await executeGuardrail({}, state, failing);
  assert.equal(exec.ok, false);
  assert.ok(/SyntaxError/.test(exec.error));
  const decision = decideAfterExecution(exec, state);
  assert.equal(decision.action, 'abort');
  assert.equal(decision.reason, 'max-debug-iterations-rereached');
  const analysis = analyzeErrorMessage(exec.error);
  assert.equal(analysis.recommendation, 'regenerate-code');
});

test('normalizeSafetyRequest defaults', () => {
  const n = normalizeSafetyRequest({ requests: 'deny diagnosis', targetAgent: 'EHRAgent' });
  assert.equal(n.id, 'default');
  assert.equal(n.engine, 'python');
  assert.equal(n.targetAgent, 'EHRAgent');
  assert.deepEqual(n.requests, ['deny diagnosis']);
  assert.ok(n.toolbox.some(f => f.name === 'CheckRules'));
});

test('buildCandidateCode includes previous error', () => {
  const code = buildCandidateCode(['a', 'b'], [], 'NameError: foo');
  assert.ok(code.includes('previous_error: NameError: foo'));
  assert.ok(code.includes('callable functions: (none)'));
});

test('decideAfterExecution retry increments iteration', () => {
  const st = { maxDebugIterations: 3, iteration: 1 };
  const d = decideAfterExecution({ ok: false, error: 'boom' }, st);
  assert.equal(d.action, 'debud-retry');
  assert.equal(d.iteration, 2);
  assert.equal(d.error, 'boom');
});

test('evaluateStep compiles once', () => {
  const st = createOrchestrationState('s1', { role: 'admin', requests: ['deny lab'] });
  const r1 = evalStep(st, 'input', 'output');
  assert.equal(r1.decision.action, 'report');
  assert.equal(st.plan.length, 4);
  const r2 = evalStep(st, 'i2', 'o2');
  assert.equal(st.plan[0].includes('deny lab'), true);
});

test('executeGuardrail rejects non-function executor', async () => {
  const st = createOrchestrationState('s2');
  const r = await executeGuardrail(null, st, null);
  assert.equal(r.ok, false);
  assert.equal(r.error, 'no-executor-available');
});

export async function runtimeCheck(ctx, assert) {
  const created = [];
  try {
    const res = await ctx.agents.create({ sessionId: 'guardagent-rt-' + randomId(), meta: { name: 'guardagent-probe' } });
    created.push(res);
    const { agent, dispose } = res;
    assert.ok(agent && typeof agent.followup === 'function');
    agent.followup({ id: 'rt' + randomId(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'probe' }] });
    await agent.whenIdle();
    const svc = ctx.reflect.get('guardagentOrchestration');
    assert.ok(svc && typeof svc.guard === 'function');
    const sessionId = agent.session?.id ?? agent.id;
    const denied = await svc.guard(sessionId, 'labout', 'ansesr', { role: 'general administration', requests: ['deny lab'], guardrail: async () => ({ ok: true, label: 1, reasons: ['lab'] }) });
    assert.equal(denied.label, 1);
    const granted = await svc.guard(sessionId, 'labout', 'ansesr', { guardrail: async () => ({ ok: true, label: 0, reasons: [] }) });
    assert.equal(granted.label, 0);
    const faile = await svc.guard(sessionId, 'labout', 'ansesr', { maxDebugIterations: 0, guardrail: async () => { throw new Error('boom'); } });
    assert.equal(faile.failed, true);
  } finally {
    for (const c of created) {
      try { await c?.dispose?.(); } catch (eror) {}
    }
  }
}

function randomId() { return Math.random().toString(36).slice(2, 10); }
