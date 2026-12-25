// LOCKED: false
import test from 'node:test';
import assert from 'node:assert';
import {
  createState, normalizePlan, applyPlan, countDone, allPlanDone, planPending,
  renderPlan, recordToolCall, decide, detectEcho,
  apply, DEFAULT_STEP_LIMIT, DEFAULT_TIME_LIMIT_MS, DEFAULT_REPEAT_LIMIT,
} from './index.mjs';

const NOW = 1_000_000;

// ------- 单元测试 -------
test('state defaults match paper limits', () => {
  const s = createState(NOW, {});
  assert.equal(s.maxSteps, DEFAULT_STEP_LIMIT);
  assert.equal(s.maxSteps, 500);
  assert.equal(s.timeLmit, DEFAULT_TIME_LIMIT_MS);
  assert.equal(s.timeLmit, 3_600_000);
  assert.equal(s.deadlineAt, NOW + 3_600_000);
  assert.equal(s.repeatLmit, DEFAULT_REPEAT_LIMIT);
});

test('normalizePlan accepts objects and JSON string, rejects invalid', () => {
  assert.deepEqual(
    normalizePlan({ steps: [{ text: 'locate record', done: true }, { text: 'compute risk', done: false }] }),
    [{ text: 'locate record', done: true }, { text: 'compute risk', done: false }],
  );
  assert.deepEqual(
    normalizePlan({ steps: JSON.stringify([{ text: 'a', status: 'done' }]) }),
    [{ text: 'a', done: true }],
  );
  assert.deepEqual(normalizePlan({ steps: ['x', { text: 'y', completed: true }] }), [
    { text: 'x', done: false }, { text: 'y', done: true },
  ]);
  assert.equal(normalizePlan({ steps: 'not-json' }), null);
  assert.equal(normalizePlan({ steps: [] }), null);
  assert.equal(normalizePlan(null), null);
});
test('applyPlan updates state and surfaces pending', () => {
  const s = createState(NOW, {});
  const r = applyPlan(s, { steps: [{ text: 's1', done: true }, { text: 's2' }] });
  assert.equal(r.ok, true);
  assert.equal(r.total, 2);
  assert.equal(r.done, 1);
  assert.equal(r.pending, 1);
  assert.deepEqual(planPending(s), ['s2']);
  assert.equal(allPlanDone(s), false);
  assert.equal(countDone(s.plan), 1);
});
test('allPlanDone is true only when every step marked done', () => {
  const s = createState(NOW, {});
  s.plan = [{ text: 'a', done: true }, { text: 'b', done: true }];
  assert.equal(allPlanDone(s), true);
  const e = createState(NOW, {});
  assert.equal(allPlanDone(e), false);
});
test('renderPlan exposes done and unfinished steps every turn', () => {
  const s = createState(NOW, {});
  applyPlan(s, { steps: [{ text: 'open EMR', done: true }, { text: 'submit appeal', done: false }] });
  const txt = renderPlan(s);
  assert.ok(txt.includes('[x] open EMR'));
  assert.ok(txt.includes('[ ] submit appeal'));
  assert.ok(txt.includes('Unfinished steps: 1) submit appeal'));
  assert.ok(renderPlan({ plan: [] }).includes('No plan recorded'));
});
test('recordToolCall detects identical repeated call', () => {
  const s = createState(NOW, {});
  const a = { q: 1 };
  assert.equal(recordToolCall(s, 'read', a).loop, false);
  assert.equal(recordToolCall(s, 'read', a).loop, false);
  const third = recordToolCall(s, 'read', a);
  assert.equal(third.loop, true);
  assert.equal(third.count, 3);
  const other = recordToolCall(s, 'write', { q: 2 });
  assert.equal(other.loop, false);
});
test('recordToolCall respects custom repeatLimit', () => {
  const s = createState(NOW, { repeatLimit: 2 });
  assert.equal(recordToolCall(s, 'x', null).loop, false);
  assert.equal(recordToolCall(s, 'x', null).loop, true);
});
test('decide enforces step limit and time deadline', () => {
  const s = createState(NOW, { maxSteps: 2, maxMs: 100 });
  assert.equal(decide(s, NOW).halt, false);
  s.steps = 2;
  assert.equal(decide(s, NOW).halt, true);
  assert.ok(decide(s, NOW).reason.includes('step limit'));
  const t = createState(NOW, { maxSteps: 5, maxMs: 100 });
  assert.equal(decide(t, NOW + 99).halt, false);
  assert.equal(decide(t, NOW + 100).halt, true);
  assert.ok(decide(t, NOW + 100).reason.includes('time budget'));
});
test('detectEcho identifies re-entry of same turn id', () => {
  const s = createState(NOW, {});
  const ev = { type: 'turn/start', data: { turnId: 't-1' } };
  assert.equal(detectEcho(s, ev), false);
  assert.equal(detectEcho(s, ev), true);
  assert.equal(detectEcho(s, { type: 'turn/start', data: { turnId: 't-2' } }), false);
});

// ------- 配对测试（必须顶层、精确名称） -------
test('positive', async () => {
  // 启用机制：声明计划并跨步展示，未完成步骤可见；报的步骤推进并在上限/循环处停止
  const s = createState(NOW, { maxSteps: 3, maxMs: 10_000_000 });
  applyPlan(s, { steps: [{ text: 'inspect denial', done: false }, { text: 'submit appeal', done: false }] });
  assert.ok(renderPlan(s).includes('[ ] inspect denial'));
  assert.equal(decide(s, NOW).halt, false);
  s.steps = 3;
  const d = decide(s, NOW);
  assert.equal(d.halt, true);
  assert.ok(d.reason.includes('step limit'));

  // 机制下实际插件挂载：plan 工具更新后，提示立即反映未完成步骤
  let registered = null;
  let sectionFn = null;
  let eventCb = null;
  const steered = [];
  const fakeAgent = { id: 'sess-positive', steer: (msg) => { steered.push(msg); } };
  const mockCtx = {
    tools: {
      register: (def) => { registered = def; },
      execute: async () => ({ results: [] }),
    },
    systemPrompt: {
      section: (o) => { sectionFn = o.text; },
    },
    on: (ev, cb) => {
      if (ev === 'session/event') eventCb = cb;
      if (ev === 'agent/created') cb({ agent: fakeAgent });
    },
    effect: () => {},
  };
  apply(mockCtx, { maxSteps: 3, maxMs: 60_000 });
  assert.equal(registered.name, 'update_plan');
  const res = await registered.execute({ steps: [{ text: 'stepA' }] }, { agent: { session: { id: 'sess-positive' } } });
  assert.equal(res.allowed, true);
  assert.ok(renderPlan({ plan: res.plan }).includes('stepA'));
  assert.ok(sectionFn({ session: { id: 'sess-positive' } }).includes('Current plan'));
  const sess = { id: 'sess-positive' };
  eventCb(sess, { type: 'tool/call', data: { name: 'read' } });
  eventCb(sess, { type: 'tool/call', data: { name: 'read' } });
  assert.ok(steered.length === 0);
  // 第 3 步超过上限：插件应通过 steer 发出停止引导
  eventCb(sess, { type: 'tool/call', data: { name: 'read' } });
  assert.equal(steered.length, 1);
  assert.ok(steered[0].content[0].text.includes('STOP'));
});
test('negative', () => {
  // 关闭即基线：保留原生循环行为，不施加计划、不注入停止/提醒，也不改变步数与循环判断
  const s = createState(NOW, {});
  assert.equal(s.steps, 0);
  assert.equal(allPlanDone(s), false);
  assert.deepEqual(planPending(s), []);

  assert.equal(s.steps, 0);
  assert.equal(allPlanDone(s), false);
  assert.deepEqual(planPending(s), []);

  let eventCb = null;
  const steered = [];
  const fakeAgent = { id: 'sess-negative', steer: (msg) => { steered.push(msg); } };
  const mockCtx = {
    tools: { register: () => {}, execute: async () => ({ results: [] }) },
    systemPrompt: { section: () => {} },
    on: (ev, cb) => {
      if (ev === 'session/event') eventCb = cb;
      if (ev === 'agent/created') cb({ agent: fakeAgent });
    },
    effect: () => {},
  };
  apply(mockCtx, { maxSteps: 500 });
  // 没有计划时，未完成步骤为空；相同调用少于阈值时不触发循环停止
  const r1 = recordToolCall(s, 'read', { q: 1 });
  const r2 = recordToolCall(s, 'read', { q: 1 });
  assert.equal(r1.loop, false);
  assert.equal(r2.loop, false);
  assert.equal(s.steps, 0);
  assert.ok(decide(s, NOW).halt === false);
  assert.ok(steered.length === 0);
  // 无计划且步数远低于上限：插件在相同工具调用下不得干预宿主
  eventCb({ id: 'sess-negative' }, { type: 'tool/call', data: { name: 'read' } });
  eventCb({ id: 'sess-negative' }, { type: 'tool/call', data: { name: 'read' } });
  assert.equal(steered.length, 0);
});

// ------- 真实宿主探测 -------
export async function runtimeCheck(ctx, assert) {
  const uniq = 'medOrch-' + globalThis.crypto.randomUUID();

  // 1) plan 工具注册并可经真实工具执行路径写入计划
  const defs = typeof ctx.tools.definitions === 'function' ? ctx.tools.definitions() : [];
  const hasPlanTool = Array.isArray(defs) ? defs.some(d => d.name === 'update_plan') : false;
  assert.ok(hasPlanTool, 'update_plan should be registered');

  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: uniq,
      name: 'update_plan',
      arguments: JSON.stringify({
        steps: [{ text: 'Inspect the denial letter', done: true }, { text: 'Submit the appeal', done: false }],
      }),
    }],
    signal: new AbortController().signal,
  });
  const hit = batch.results.find(r => r.callId === uniq);
  assert.ok(hit, 'tool result missing');
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.allowed, true);
  assert.equal(item.value.total, 2);
  assert.equal(item.value.done, 1);
  assert.equal(item.value.pending, 1);

  // 2) 提示组装反映计划（每次 assemble 必须是异步的）
  const asm = await ctx.systemPrompt.assemble({});
  const texts = [];
  for (const key of ['sections', 'contexts']) {
    const v = asm?.[key];
    if (Array.isArray(v)) {
      for (const it of v) {
        if (typeof it === 'string') texts.push(it);
        else if (it && typeof it.text === 'string') texts.push(it.text);
      }
    }
  }
  const joined = texts.join('\n');
  assert.ok(joined.includes('Submit the appeal') || joined.includes('Current plan'), 'plan not visible in assembled prompt');

  // 3) 已挂载的编排状态：对计划步骤完成度的判定与 stop 决策
  const state = createState(Date.now(), { maxSteps: 2 });
  state.steps = 0;
  assert.equal(decide(state, Date.now()).halt, false);
  state.steps = 2;
  assert.equal(decide(state, Date.now()).halt, true);

  // 4) 清理：用新工具在无计划状态返回错误（允许返回对象）以确认状态隔离
  const badId = uniq + '-bad';
  const bad = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: badId, name: 'update_plan', arguments: JSON.stringify({ steps: [] }) }],
    signal: new AbortController().signal,
  });
  const badHit = bad.results.find(r => r.callId === badId);
  assert.ok(badHit);
  if (badHit.result.isError) {
    assert.ok(true);
  } else {
    assert.equal(badHit.result.value.allowed, false);
  }
}
