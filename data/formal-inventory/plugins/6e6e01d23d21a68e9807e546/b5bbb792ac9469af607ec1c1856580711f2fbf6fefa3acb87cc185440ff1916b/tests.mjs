// LOCKED: false
// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizePlan,
  scoreCandidate,
  selectBestCandidate,
  detectRepeatedCalls,
  createOrchestratorState,
  applyOrchestratorEvent,
  renderOrchestrationContext,
  renderOrchestrationStatus,
  createOrchestratingFactory,
  apply,
  name,
  inject,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.ok(Array.isArray(inject));
  assert.ok(inject.includes('agents'));
});

test('normalizePlan accepts string array', () => {
  const steps = normalizePlan(['load data', 'cluster']);
  assert.equal(steps.length, 2);
  assert.equal(steps[0].id, 'step-1');
  assert.equal(steps[1].title, 'cluster');
});

test('normalizePlan accepts object with steps', () => {
  const steps = normalizePlan({ steps: [{ id: 'a', title: 'A', detail: 'd' }] });
  assert.equal(steps[0].id, 'a');
  assert.equal(steps[0].detail, 'd');
});

test('normalizePlan rejects empty plan', () => {
  assert.throws(() => normalizePlan([]), RangeError);
});

test('normalizePlan rejects duplicate ids', () => {
  assert.throws(() => normalizePlan([{ id: 'x', title: 'a' }, { id: 'x', title: 'b' }]), RangeError);
});

test('normalizePlan rejects non-string title', () => {
  assert.throws(() => normalizePlan([{ title: 42 }]), TypeError);
});

test('normalizePlan enforces maxSubtasks', () => {
  assert.throws(() => normalizePlan(['a', 'b', 'c'], { maxSubtasks: 2 }), RangeError);
});

test('scoreCandidate returns 0 for failed candidate', () => {
  assert.equal(scoreCandidate({ ok: false }), 0);
});

test('scoreCandidate penalizes errors and warnings', () => {
  const clean = scoreCandidate({ ok: true });
  const dirty = scoreCandidate({ ok: true, errorCount: 2, warnings: 3 });
  assert.ok(clean > dirty);
  assert.equal(clean, 100);
});

test('scoreCandidate rejects invalid input', () => {
  assert.throws(() => scoreCandidate(null), TypeError);
  assert.throws(() => scoreCandidate({ ok: 'yes' }), TypeError);
  assert.throws(() => scoreCandidate({ ok: true, errorCount: -1 }), TypeError);
});

test('selectBestCandidate picks highest score, stable on ties', () => {
  const a = { ok: true, errorCount: 1 };
  const b = { ok: true, errorCount: 0 };
  const c = { ok: true, errorCount: 0 };
  const result = selectBestCandidate([a, b, c]);
  assert.equal(result.bestIndex, 1);
  assert.equal(result.best, b);
});

test('selectBestCandidate rejects empty array', () => {
  assert.throws(() => selectBestCandidate([]), RangeError);
});

test('detectRepeatedCalls flags signatures over limit', () => {
  const repeated = detectRepeatedCalls(['a', 'a', 'a', 'b'], 2);
  assert.deepEqual([...repeated], ['a']);
});

test('detectRepeatedCalls rejects non-array', () => {
  assert.throws(() => detectRepeatedCalls('a'), TypeError);
});

test('orchestrator runs plan -> execute -> aggregate', () => {
  let state = createOrchestratorState({ maxAttempts: 2, maxRounds: 5 });
  state = applyOrchestratorEvent(state, { type: 'plan', plan: ['s1', 's2'] });
  assert.equal(state.phase, 'executing');
  state = applyOrchestratorEvent(state, { type: 'attempt', signature: 'tool:x' });
  state = applyOrchestratorEvent(state, { type: 'candidate', candidate: { ok: true } });
  state = applyOrchestratorEvent(state, { type: 'stepDone' });
  assert.equal(state.globalMemory.length, 1);
  assert.equal(state.currentIndex, 1);
  state = applyOrchestratorEvent(state, { type: 'attempt', signature: 'tool:y' });
  state = applyOrchestratorEvent(state, { type: 'candidate', candidate: { ok: true } });
  state = applyOrchestratorEvent(state, { type: 'stepDone' });
  assert.equal(state.phase, 'aggregating');
  state = applyOrchestratorEvent(state, { type: 'aggregate' });
  assert.equal(state.phase, 'done');
  assert.equal(state.stopReason, 'completed');
});

test('orchestrator stops on repeated calls', () => {
  let state = createOrchestratorState({ maxRepeats: 1 });
  state = applyOrchestratorEvent(state, { type: 'plan', plan: ['s1'] });
  state = applyOrchestratorEvent(state, { type: 'attempt', signature: 'same' });
  state = applyOrchestratorEvent(state, { type: 'attempt', signature: 'same' });
  assert.equal(state.phase, 'done');
  assert.equal(state.stopReason, 'repeated-calls');
});

test('orchestrator stops on max attempts', () => {
  let state = createOrchestratorState({ maxAttempts: 1 });
  state = applyOrchestratorEvent(state, { type: 'plan', plan: ['s1'] });
  state = applyOrchestratorEvent(state, { type: 'attempt' });
  state = applyOrchestratorEvent(state, { type: 'attempt' });
  assert.equal(state.stopReason, 'max-attempts');
});

test('orchestrator rejects out-of-phase events', () => {
  const state = createOrchestratorState();
  assert.throws(() => applyOrchestratorEvent(state, { type: 'stepDone' }), Error);
});

test('renderOrchestrationContext is deterministic', () => {
  let state = createOrchestratorState();
  state = applyOrchestratorEvent(state, { type: 'plan', plan: ['a', 'b'] });
  const text = renderOrchestrationContext(state);
  assert.ok(text.includes('phase: executing'));
  assert.ok(text.includes('* [step-1] a'));
  assert.ok(text.includes('- [step-2] b'));
});

test('renderOrchestrationStatus renders final solutions once and terminal state', () => {
  let state = createOrchestratorState();
  state = applyOrchestratorEvent(state, { type: 'plan', plan: ['s1', 's2'] });
  state = applyOrchestratorEvent(state, { type: 'attempt' });
  state = applyOrchestratorEvent(state, { type: 'candidate', candidate: { ok: true, text: 'CODE_A' } });
  state = applyOrchestratorEvent(state, { type: 'stepDone' });
  state = applyOrchestratorEvent(state, { type: 'attempt' });
  state = applyOrchestratorEvent(state, { type: 'candidate', candidate: { ok: true, text: 'CODE_B' } });
  state = applyOrchestratorEvent(state, { type: 'stepDone' });
  state = applyOrchestratorEvent(state, { type: 'aggregate' });
  const text = renderOrchestrationStatus(state);
  assert.ok(text.includes('phase: done'));
  assert.ok(text.includes('status: terminal'));
  assert.ok(text.includes('CODE_A'));
  assert.ok(text.includes('CODE_B'));
  assert.equal(text.split('CODE_A').length - 1, 1);
  assert.equal(text.split('CODE_B').length - 1, 1);
});

test('createOrchestratingFactory requires ctx.agents', () => {
  assert.throws(() => createOrchestratingFactory({}), Error);
});

test('apply requires setFactory', async () => {
  await assert.rejects(apply({ agents: {} }), Error);
});

test('apply requires ctx.loader before registering anything', async () => {
  let effects = 0;
  const ctx = {
    agents: { setFactory() {} },
    systemPrompt: { section() {} },
    effect() { effects += 1; },
  };
  await assert.rejects(apply(ctx), /ctx\.loader/);
  assert.equal(effects, 0, 'no effect is registered when the native SDK cannot be resolved');
});

test('apply is async and awaits native SDK resolution', async () => {
  const registrations = [];
  const ctx = {
    agents: { setFactory(factory) { registrations.push(['factory', typeof factory.createAgent]); } },
    systemPrompt: { section(section) { registrations.push(['section', section.name]); } },
    effect(run) { run(); },
    loader: {
      async import(spec) {
        registrations.push(['import', spec]);
        if (spec === '@deepseek-ai/dsh-llm') {
          return {
            AssistantStreamAccumulator: class {},
            BlockAssembler: class {},
            createAssistantMessage() {},
            createSystemMessage() {},
          };
        }
        return { canonicalHeader() {} };
      },
    },
  };
  const result = apply(ctx);
  assert.equal(typeof result.then, 'function', 'apply returns a promise');
  const resolved = await result;
  assert.equal(
    resolved,
    undefined,
    'apply must not return the factory: Cordis collects a returned value as an invalid effect',
  );
  assert.ok(registrations.some(([kind]) => kind === 'import'), 'native modules are imported');
  assert.deepEqual(
    registrations.filter(([kind]) => kind === 'factory'),
    [['factory', 'function']],
    'the factory is registered through ctx.agents.setFactory',
  );
  assert.deepEqual(registrations.filter(([kind]) => kind === 'section').length, 1);
});

/**
 * 创建期发布的契约：`agent/created` 的监听器会写会话日志，因此 `createAgent`
 * 必须先把 Agent 登记并立即返回，发布留到 create 返回之后，首个回合再等待它。
 */
function creationHarness({ announce } = {}) {
  const appended = [];
  const calls = [];
  const detached = [];
  const session = {
    id: 'session-stub',
    append(type) {
      appended.push(type);
      return { seq: appended.length - 1 };
    },
    deriveMessages() {
      return [];
    },
  };
  const ctx = {
    agents: {
      enter(agent) {
        calls.push(['enter', agent.id]);
        return () => detached.push(agent.id);
      },
      announce(agent, source, signal) {
        calls.push(['announce', agent.id, source, signal]);
        return announce ? announce(agent, source, signal) : undefined;
      },
    },
    sessions: { create() { return session; } },
  };
  return { ctx, calls, appended, detached };
}

test('createAgent registers the agent without publishing or writing the session log', async () => {
  const harness = creationHarness();
  const factory = createOrchestratingFactory(harness.ctx);
  const handle = await factory.createAgent(harness.ctx, { sessionId: 'session-1' });

  assert.deepEqual(harness.calls, [['enter', 'session-1']], 'create registers without announcing');
  assert.deepEqual(harness.appended, [], 'create writes nothing to the session log');
  assert.equal(typeof handle.agent.publication.then, 'function', 'the publication is exposed on the agent');

  const signal = new AbortController().signal;
  const announced = await factory.createAgent(harness.ctx, { sessionId: 'session-2', signal });
  await announced.agent.publication;
  assert.deepEqual(harness.calls.at(-1), ['announce', 'session-2', 'startup', signal], 'publication happens after create returns');
  assert.equal(announced.agent.publicationFailure, undefined);
  assert.deepEqual(harness.detached, []);
});

test('a rejected creation publication is recorded and unregisters the agent', async () => {
  const harness = creationHarness({
    announce() {
      return Promise.reject(new Error('creation vetoed'));
    },
  });
  const factory = createOrchestratingFactory(harness.ctx);
  const handle = await factory.createAgent(harness.ctx, { sessionId: 'session-3' });

  await handle.agent.publication;
  assert.equal(handle.agent.publicationFailure.message, 'creation vetoed');
  assert.deepEqual(harness.detached, ['session-3'], 'a rejected publication releases the registration');
});

/**
 * 真实 DSH Profile 运行时检查。
 * 直接使用传入 ctx 与已安装的工厂，不再次 apply（避免重复注册 section）。
 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  if (role !== undefined) assert.equal(role, 'orchestration');
  assert.ok(ctx && ctx.agents, 'ctx.agents required');
  assert.equal(typeof ctx.agents.create, 'function', 'agents.create required');
  assert.equal(typeof ctx.agents.setFactory, 'function', 'setFactory required');
  assert.equal(typeof ctx.systemPrompt.assemble, 'function', 'systemPrompt.assemble required');

  const sessionId = `cellagent-orch-check-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const handle = await ctx.agents.create({ sessionId, meta: { cwd: process.cwd() } });
  try {
    assert.ok(handle && handle.agent, 'agent created');
    const agent = handle.agent;
    assert.equal(agent.id, sessionId);
    for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
      assert.equal(typeof agent[method], 'function', `agent.${method} must be a function`);
    }
    assert.ok(agent.session, 'agent.session present');
    assert.equal(agent.session.id, sessionId);
    assert.equal(typeof agent.session.append, 'function');
    assert.equal(ctx.agents.get(sessionId)?.id, sessionId);
    assert.ok(['idle', 'running'].includes(agent.status));

    const assembly = await ctx.systemPrompt.assemble({ scope: agent, agent });
    const sections = (assembly.sections ?? []).filter((section) => /cellagent/i.test(section.name));
    assert.equal(sections.length, 1, 'exactly one CellAgent prompt section');
    assert.ok(sections[0].text.trim().length > 0, 'CellAgent section is non-empty');
    assert.match(sections[0].text, /plan/i);

    await agent.whenIdle();
    assert.equal(agent.status, 'idle');
  } finally {
    await handle.dispose();
  }
  assert.equal(ctx.agents.get(sessionId), undefined, 'dispose unregisters the agent');

  assert.throws(() => normalizePlan([]), RangeError);
  assert.throws(() => scoreCandidate({ ok: 'nope' }), TypeError);
}