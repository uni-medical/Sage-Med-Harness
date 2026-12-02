// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeAgentSpec,
  buildSupportPrompt,
  mergeState,
  extractTasks,
  gcTasks,
  buildPrimaryPrompt,
  planTurn,
  apply,
} from './index.mjs';

/* ------------------------- 单元测试 ------------------------- */

test('normalizeAgentSpec applies defaults', () => {
  assert.deepEqual(normalizeAgentSpec({ id: 'labs' }), {
    id: 'labs',
    mode: 'sync',
    ttlTurns: 2,
    priority: 0,
  });
});

test('normalizeAgentSpec rejects bad mode', () => {
  assert.throws(() => normalizeAgentSpec({ id: 'x', mode: 'parallel' }), RangeError);
});

test('normalizeAgentSpec rejects empty id', () => {
  assert.throws(() => normalizeAgentSpec({ id: '' }), RangeError);
});

test('normalizeAgentSpec rejects negative ttl', () => {
  assert.throws(() => normalizeAgentSpec({ id: 'x', ttlTurns: -1 }), RangeError);
});

test('buildSupportPrompt is deterministic and includes history and state', () => {
  const p = buildSupportPrompt(
    { id: 'labs' },
    [{ user: 'my a1c is 5', response: 'noted' }],
    { a1c: 5 },
  );
  assert.equal(
    p,
    [
      '[support-agent:labs]',
      'task: inspect the conversation and emit structured fields',
      'history:',
      '  user: my a1c is 5',
      '  assistant: noted',
      'state:',
      '  a1c=5',
    ].join('\n'),
  );
});

test('buildSupportPrompt handles empty history and state', () => {
  const p = buildSupportPrompt({ id: 'labs' }, [], {});
  assert.match(p, /\(empty\)/);
});

test('buildSupportPrompt rejects non-array history', () => {
  assert.throws(() => buildSupportPrompt({ id: 'labs' }, 'nope', {}), TypeError);
});

test('mergeState returns a new object and does not mutate input', () => {
  const state = { a: 1 };
  const next = mergeState(state, { fields: { b: 2 } });
  assert.deepEqual(next, { a: 1, b: 2 });
  assert.deepEqual(state, { a: 1 });
  assert.notEqual(next, state);
});

test('mergeState rejects non-object fields', () => {
  assert.throws(() => mergeState({}, { fields: [] }), TypeError);
});

test('extractTasks normalizes tasks with source and turn', () => {
  const tasks = extractTasks(
    { tasks: [{ key: 'k1', text: 'ask about swelling' }] },
    'labs',
    3,
  );
  assert.deepEqual(tasks, [
    { key: 'k1', text: 'ask about swelling', source: 'labs', createdTurn: 3, ttlTurns: 2 },
  ]);
});

test('extractTasks rejects missing text', () => {
  assert.throws(() => extractTasks({ tasks: [{ key: 'k1' }] }, 'labs', 0), TypeError);
});

test('gcTasks drops expired tasks', () => {
  const tasks = [
    { key: 'old', text: 't', source: 'a', createdTurn: 0, ttlTurns: 1 },
    { key: 'new', text: 't', source: 'a', createdTurn: 4, ttlTurns: 1 },
  ];
  const kept = gcTasks(tasks, 5);
  assert.deepEqual(kept.map((t) => t.key), ['new']);
});

test('gcTasks keeps only the newest task per key', () => {
  const tasks = [
    { key: 'dup', text: 'old', source: 'a', createdTurn: 1, ttlTurns: 5 },
    { key: 'dup', text: 'new', source: 'b', createdTurn: 3, ttlTurns: 5 },
  ];
  const kept = gcTasks(tasks, 3);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].text, 'new');
});

test('gcTasks orders by priority then recency then key', () => {
  const tasks = [
    { key: 'b', text: 't', source: 'a', createdTurn: 1, ttlTurns: 9, priority: 0 },
    { key: 'a', text: 't', source: 'a', createdTurn: 1, ttlTurns: 9, priority: 0 },
    { key: 'c', text: 't', source: 'a', createdTurn: 1, ttlTurns: 9, priority: 5 },
  ];
  assert.deepEqual(gcTasks(tasks, 1).map((t) => t.key), ['c', 'a', 'b']);
});

test('gcTasks rejects negative turn', () => {
  assert.throws(() => gcTasks([], -1), RangeError);
});

test('buildPrimaryPrompt renders state and tasks', () => {
  const p = buildPrimaryPrompt(
    [{ user: 'hi', response: 'hello' }],
    { bp: 150 },
    [{ key: 'k', text: 'warn about sodium', source: 'nutrition', createdTurn: 0, ttlTurns: 2 }],
  );
  assert.match(p, /bp=150/);
  assert.match(p, /- \[nutrition\] warn about sodium/);
});

test('buildPrimaryPrompt marks empty tasks', () => {
  assert.match(buildPrimaryPrompt([], {}, []), /pending-tasks:\n  \(none\)/);
});

test('planTurn splits sync and async agents', () => {
  const plan = planTurn({
    turn: 0,
    history: [],
    state: {},
    agents: [{ id: 'a', mode: 'sync' }, { id: 'b', mode: 'async' }],
    pendingTasks: [],
    outputs: {},
  });
  assert.deepEqual(plan.syncAgents, ['a']);
  assert.deepEqual(plan.asyncAgents, ['b']);
  assert.deepEqual(plan.deferred, ['b']);
});

test('planTurn merges outputs into state and tasks', () => {
  const plan = planTurn({
    turn: 2,
    history: [{ user: 'u', response: 'r' }],
    state: { a: 1 },
    agents: [{ id: 'labs' }],
    pendingTasks: [],
    outputs: {
      labs: { fields: { a1c: 5.6 }, tasks: [{ key: 't1', text: 'compare to prior' }] },
    },
  });
  assert.deepEqual(plan.nextState, { a: 1, a1c: 5.6 });
  assert.equal(plan.tasks.length, 1);
  assert.equal(plan.tasks[0].key, 't1');
  assert.match(plan.primaryPrompt, /a1c=5\.6/);
});

test('planTurn preemption returns empty plan and preserves state', () => {
  const plan = planTurn({
    turn: 3,
    history: [],
    state: { keep: true },
    agents: [{ id: 'labs' }],
    pendingTasks: [{ key: 'k', text: 't', source: 'labs', createdTurn: 3, ttlTurns: 2 }],
    outputs: { labs: { fields: { x: 1 } } },
    preempted: true,
  });
  assert.equal(plan.preempted, true);
  assert.deepEqual(plan.nextState, { keep: true });
  assert.equal(plan.primaryPrompt, null);
  assert.equal(plan.tasks.length, 1);
});

test('planTurn rejects duplicate agent ids', () => {
  assert.throws(
    () => planTurn({ turn: 0, agents: [{ id: 'x' }, { id: 'x' }] }),
    RangeError,
  );
});

test('planTurn rejects non-object outputs', () => {
  assert.throws(() => planTurn({ turn: 0, outputs: [] }), TypeError);
});

test('apply exposes a service with plan/recordResponse/preempt', () => {
  const provided = {};
  const ctx = {
    provide(k, v) {
      provided[k] = v;
    },
  };
  const svc = apply(ctx, { agents: [{ id: 'labs' }] });
  assert.equal(provided.polarisOrchestratorService, svc);
  const plan = svc.plan('s1', 'my a1c is 5', {
    labs: { fields: { a1c: 5 }, tasks: [{ key: 'k', text: 'note' }] },
  });
  assert.equal(plan.turn, 0);
  assert.equal(plan.tasks.length, 1);
  svc.recordResponse('s1', 'thanks');
  const snap = svc.snapshot('s1');
  assert.equal(snap.turn, 1);
  assert.equal(snap.history[0].response, 'thanks');
  const pre = svc.preempt('s1');
  assert.equal(pre.preempted, true);
});

/* --------------- 修复新增：幂等、会话感知、真实派发 --------------- */

function fakeCtx() {
  const provided = {};
  const contexts = [];
  return {
    provided,
    contexts,
    ctx: {
      provide(key, value) {
        provided[key] = value;
      },
      systemPrompt: {
        context(definition) {
          contexts.push(definition);
        },
      },
    },
  };
}

test('apply is idempotent on an already-initialized host context', () => {
  const existing = {
    plan() {},
    recordResponse() {},
    preempt() {},
    snapshot() {},
    reset() {},
  };
  let provideCalls = 0;
  const ctx = {
    provide() {
      provideCalls += 1;
    },
    reflect: {
      get(name) {
        return name === 'polarisOrchestratorService' ? existing : undefined;
      },
    },
  };
  const svc = apply(ctx, { agents: [{ id: 'labs' }] });
  assert.equal(svc, existing, 'apply must reuse the live service instead of re-registering');
  assert.equal(provideCalls, 0, 'apply must not provide the same service twice');
});

test('prompt context injects the live session state for the assembling agent', () => {
  const { ctx, contexts } = fakeCtx();
  const svc = apply(ctx, { agents: [{ id: 'labs' }] });
  svc.plan('session-a', 'my a1c came back', {
    labs: {
      fields: { carePlan: 'CARE-PLAN-X' },
      tasks: [{ key: 'live', text: 'LIVE-TASK-X', ttlTurns: 1 }],
    },
  });
  const definition = contexts.find((c) => c.name === 'polarisOrchestrator:constellation');
  assert.ok(definition, 'constellation context must be registered');

  const text = definition.text({ agent: { id: 'session-a' }, scope: { id: 'session-a' } });
  assert.match(text, /Constellation orchestration is active/);
  assert.match(text, /LIVE-TASK-X/, 'the live task must be materialized for its own session');
  assert.match(text, /carePlan="CARE-PLAN-X"/, 'merged state must be materialized');

  const other = definition.text({ agent: { id: 'session-b' }, scope: { id: 'session-b' } });
  assert.ok(!other.includes('LIVE-TASK-X'), 'other sessions must not see this state');

  const orphan = definition.text({});
  assert.ok(!orphan.includes('LIVE-TASK-X'), 'diagnostic assembly must not leak session state');
});

test('dispatchTurn runs sync support agents and merges their structured output', async () => {
  const { ctx } = fakeCtx();
  const svc = apply(ctx, {
    agents: [{ id: 'labs', mode: 'sync' }, { id: 'nutrition', mode: 'async' }],
  });
  const calls = [];
  const dispatcher = async (request) => {
    calls.push({ agentId: request.agentId, mode: request.mode, prompt: request.prompt });
    if (request.agentId === 'labs') {
      return {
        fields: { a1c: 5.4 },
        tasks: [{ key: 'trend', text: 'DISPATCH-SYNC-TASK', ttlTurns: 1 }],
      };
    }
    return {
      fields: { diet: 'low-sodium' },
      tasks: [{ key: 'sodium', text: 'DISPATCH-ASYNC-TASK', ttlTurns: 1 }],
    };
  };

  const plan = await svc.dispatchTurn('s1', 'my a1c and my diet', { dispatch: dispatcher });
  assert.equal(plan.preempted, false);
  assert.equal(plan.nextState.a1c, 5.4, 'sync output must be merged in the same turn');
  assert.equal(plan.tasks.length, 1);
  assert.equal(plan.tasks[0].text, 'DISPATCH-SYNC-TASK');
  assert.ok(!plan.primaryPrompt.includes('low-sodium'), 'async output must not leak into the launching turn');

  assert.equal(calls.length, 2, 'both sync and async support agents must be dispatched');
  const labsPrompt = calls.find((c) => c.agentId === 'labs').prompt;
  assert.match(labsPrompt, /\[support-agent:labs\]/, 'the deterministic support prompt must be sent');
  assert.match(labsPrompt, /my a1c and my diet/, 'the prompt must be built from the current history');

  await svc.whenIdle('s1');
  const next = svc.plan('s1', 'and at restaurants?', {});
  assert.equal(next.nextState.a1c, 5.4, 'state must persist across turns');
  assert.equal(next.nextState.diet, 'low-sodium', 'the async output must merge on the next turn');
  const texts = next.tasks.map((t) => t.text);
  assert.ok(texts.includes('DISPATCH-ASYNC-TASK'), 'the async task must reach the next turn');
});

test('dispatchTurn records support-agent failures without corrupting state', async () => {
  const { ctx } = fakeCtx();
  const svc = apply(ctx, { agents: [{ id: 'labs', mode: 'sync' }] });
  const plan = await svc.dispatchTurn('err', 'hello', {
    dispatch: async () => {
      throw new Error('support agent unavailable');
    },
  });
  assert.equal(plan.preempted, false);
  assert.deepEqual(plan.nextState, {}, 'a failed dispatch must not fabricate state');
  assert.equal(plan.tasks.length, 0);
  const snapshot = svc.snapshot('err');
  assert.equal(snapshot.dispatchErrors.length, 1);
  assert.match(snapshot.dispatchErrors[0].message, /support agent unavailable/);
});

test('dispatchTurn requires a dispatcher instead of silently faking output', async () => {
  const { ctx } = fakeCtx();
  const svc = apply(ctx, { agents: [{ id: 'labs' }] });
  await assert.rejects(() => svc.dispatchTurn('missing', 'hello'), /no support-agent dispatcher/);
});

test('dispatchTurn honours preemption without consuming support output', async () => {
  const { ctx } = fakeCtx();
  const svc = apply(ctx, { agents: [{ id: 'labs', mode: 'sync' }] });
  svc.plan('pre', 'seed', {
    labs: { fields: { stable: 'kept' }, tasks: [{ key: 'keep', text: 'KEEP-TASK', ttlTurns: 3 }] },
  });
  let dispatchCalls = 0;
  const plan = await svc.dispatchTurn('pre', 'interrupt', {
    preempted: true,
    dispatch: async () => {
      dispatchCalls += 1;
      return { fields: { stable: 'replaced' } };
    },
  });
  assert.equal(plan.preempted, true);
  assert.equal(plan.primaryPrompt, null);
  assert.equal(dispatchCalls, 0, 'a preempted turn must not dispatch support agents');
  assert.equal(svc.snapshot('pre').state.stable, 'kept');
});

/* ------------------------- 真实 DSH 运行时检查 ------------------------- */

export async function runtimeCheck(ctx, assert, info) {
  assert.ok(ctx, 'ctx is required');
  assert.equal(typeof ctx.provide, 'function', 'ctx.provide must exist');

  // 幂等：宿主已应用该插件时复用同一服务，不会重复注册。
  const service = apply(ctx, {
    agents: [
      { id: 'labs', mode: 'sync', priority: 2 },
      { id: 'nutrition', mode: 'async', priority: 1 },
    ],
  });

  assert.ok(service, 'apply must return the orchestration service');

  // 1) 真实服务调用：同步 agent 输出进入状态与任务，异步 agent 本轮未返回则延后。
  const plan = service.plan('runtime-check', 'my a1c is 5.6 and I want restaurant advice', {
    labs: {
      fields: { a1c: 5.6 },
      tasks: [{ key: 'a1c-trend', text: 'compare a1c to prior value', ttlTurns: 1 }],
    },
  });

  assert.equal(plan.preempted, false);
  assert.deepEqual(plan.syncAgents, ['labs']);
  assert.deepEqual(plan.asyncAgents, ['nutrition']);
  assert.deepEqual(plan.deferred, ['nutrition']);
  assert.equal(plan.nextState.a1c, 5.6);
  assert.equal(plan.tasks.length, 1);
  assert.equal(plan.tasks[0].key, 'a1c-trend');
  assert.match(plan.primaryPrompt, /a1c=5\.6/);
  assert.match(plan.primaryPrompt, /compare a1c to prior value/);

  // 2) 与默认行为不同的实际结果：异步 agent 在后续回合返回后，任务被注入。
  service.recordResponse('runtime-check', 'your a1c is slightly high');
  const plan2 = service.plan('runtime-check', 'what should I eat at Bonefish?', {
    nutrition: {
      fields: { restaurant: 'Bonefish' },
      tasks: [{ key: 'sodium', text: 'keep sodium under 600mg' }],
    },
  });
  assert.equal(plan2.turn, 1);
  assert.equal(plan2.nextState.restaurant, 'Bonefish');
  const keys = plan2.tasks.map((t) => t.key).sort();
  assert.deepEqual(keys, ['a1c-trend', 'sodium']);
  assert.match(plan2.primaryPrompt, /keep sodium under 600mg/);

  // 3) 过期清理：ttl=1 的任务创建于 turn 0，到 turn 2 必须消失。
  service.recordResponse('runtime-check', 'noted');
  const plan3 = service.plan('runtime-check', 'anything else?', {});
  assert.equal(plan3.turn, 2);
  const keys3 = plan3.tasks.map((t) => t.key);
  assert.ok(!keys3.includes('a1c-trend'), 'expired task must be garbage collected');

  // 4) 抢占：新语音活动作废本轮星座计算。
  const pre = service.preempt('runtime-check');
  assert.equal(pre.preempted, true);
  const plan4 = service.plan('runtime-check', 'wait, one more thing', {}, { preempted: true });
  assert.equal(plan4.preempted, true);
  assert.equal(plan4.primaryPrompt, null);

  // 5) 拒绝/缺失输入路径。
  assert.throws(() => service.plan('runtime-check', 'x', { labs: { fields: [] } }), TypeError);
  assert.throws(() => planTurn({ turn: 0, agents: [{ id: 'a' }, { id: 'a' }] }), RangeError);
  assert.throws(() => normalizeAgentSpec({ id: 'a', mode: 'bogus' }), RangeError);

  // 6) 若宿主提供 systemPrompt，验证上下文真实进入组装结果。
  if (ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function') {
    const assembled = await ctx.systemPrompt.assemble({});
    const contexts = Array.isArray(assembled && assembled.contexts) ? assembled.contexts : [];
    const hit = contexts.find((c) => c && c.name === 'polarisOrchestrator:constellation');
    assert.ok(hit, 'constellation context must be registered in assembled prompt');
    assert.equal(typeof hit.text, 'string');
    assert.match(hit.text, /Constellation orchestration is active/);
  }

  return { ok: true, entryId: info && info.entryId, role: info && info.role };
}