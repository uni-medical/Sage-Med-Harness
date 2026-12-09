// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, __internal } from './index.mjs';

const { createOrchestrator, normalizePlan, topoOrder, selectHandler, validateResult, createOrchestrationTool } = __internal;

test('normalizePlan rejects empty steps', () => {
  assert.throws(() => normalizePlan({ steps: [] }), /non-empty array/);
});

test('normalizePlan rejects duplicate ids', () => {
  assert.throws(() => normalizePlan({ steps: [{ id: 'a' }, { id: 'a' }] }), /duplicate step id/);
});

test('normalizePlan rejects unknown dependency', () => {
  assert.throws(() => normalizePlan({ steps: [{ id: 'a', requires: ['zzz'] }] }), /unknown step/);
});

test('normalizePlan rejects invalid role', () => {
  assert.throws(() => normalizePlan({ steps: [{ id: 'a', role: 'wizard' }] }), /role must be one of/);
});

test('topoOrder respects dependencies', () => {
  const plan = normalizePlan({ steps: [{ id: 'b', requires: ['a'] }, { id: 'a' }] });
  const order = topoOrder(plan.steps).map((s) => s.id);
  assert.deepEqual(order, ['a', 'b']);
});

test('topoOrder detects cycles', () => {
  const plan = normalizePlan({ steps: [{ id: 'a', requires: ['b'] }, { id: 'b', requires: ['a'] }] });
  assert.throws(() => topoOrder(plan.steps), /cyclic dependency/);
});

test('selectHandler prefers role match', () => {
  const handlers = [
    { id: 'h1', role: 'kernel', tags: [] },
    { id: 'h2', role: 'research', tags: [] },
  ];
  const chosen = selectHandler(handlers, { role: 'research', tags: [] });
  assert.equal(chosen.id, 'h2');
});

test('selectHandler uses capability tags across roles', () => {
  const handlers = [
    { id: 'h1', role: 'kernel', tags: ['imagej'] },
    { id: 'h2', role: 'kernel', tags: ['imagej', 'segmentation'] },
  ];
  const chosen = selectHandler(handlers, { role: 'general', tags: ['segmentation'] });
  assert.equal(chosen.id, 'h2');
});

test('selectHandler returns null when nothing matches', () => {
  const handlers = [{ id: 'h1', role: 'kernel', tags: ['x'] }];
  assert.equal(selectHandler(handlers, { role: 'enhancement', tags: ['y'] }), null);
});

test('validateResult rejects missing ok flag', () => {
  assert.equal(validateResult({}).ok, false);
  assert.equal(validateResult({ ok: true }).ok, true);
  assert.equal(validateResult({ ok: false, reason: 'boom' }).reason, 'boom');
});

test('executePlan runs steps in dependency order and collects outputs', async () => {
  const orch = createOrchestrator({ maxAttempts: 1 });
  const seen = [];
  orch.registerHandler({ id: 'k', role: 'kernel', run: async ({ step }) => { seen.push(step.id); return { ok: true, value: step.id.toUpperCase() }; } });
  const res = await orch.executePlan({ steps: [{ id: 'b', role: 'kernel', requires: ['a'] }, { id: 'a', role: 'kernel' }] });
  assert.equal(res.status, 'succeeded');
  assert.deepEqual(seen, ['a', 'b']);
  assert.equal(res.outputs.a, 'A');
  assert.equal(res.outputs.b, 'B');
});

test('executePlan retries then fails', async () => {
  const orch = createOrchestrator({ maxAttempts: 2 });
  let calls = 0;
  orch.registerHandler({ id: 'k', role: 'kernel', run: async () => { calls += 1; return { ok: false, reason: 'nope' }; } });
  const res = await orch.executePlan({ steps: [{ id: 'a', role: 'kernel' }] });
  assert.equal(res.status, 'failed');
  assert.equal(calls, 2);
  assert.equal(res.steps[0].error, 'nope');
});

test('executePlan marks unrouted steps', async () => {
  const orch = createOrchestrator({});
  const res = await orch.executePlan({ steps: [{ id: 'a', role: 'research' }] });
  assert.equal(res.status, 'failed');
  assert.equal(res.steps[0].status, 'unrouted');
});

test('executePlan enforces maxSteps', async () => {
  const orch = createOrchestrator({ maxSteps: 1 });
  await assert.rejects(() => orch.executePlan({ steps: [{ id: 'a' }, { id: 'b' }] }), /exceeding maxSteps/);
});

test('orchestration tool declares a real plan schema and executes a plan', async () => {
  const orch = createOrchestrator({});
  orch.registerHandler({ id: 'k', role: 'kernel', tags: ['imagej'], run: async () => ({ ok: true, value: 'image-ready' }) });
  const tool = createOrchestrationTool(orch);
  assert.equal(tool.name, 'copilotj_leader_orchestrate');
  assert.equal(tool.parameters.type, 'object');
  assert.ok(tool.parameters.properties.plan);
  assert.ok(tool.parameters.properties.plan.properties.steps);
  assert.ok(Array.isArray(tool.parameters.required) && tool.parameters.required.length === 0);
  const report = await tool.execute({ planId: 'unit-plan', plan: { steps: [{ id: 'scan', role: 'kernel', tags: ['imagej'] }] } }, { signal: new AbortController().signal });
  assert.equal(report.planId, 'unit-plan');
  assert.equal(report.status, 'succeeded');
  assert.equal(report.steps[0].handlerId, 'k');
  assert.equal(report.outputs.scan, 'image-ready');
  const rendered = tool.output.render({}, report);
  assert.match(rendered[0].text, /copilotj|scan/);
});

test('apply registers prefixed service, model-visible tool and prompt state', async () => {
  const provided = {};
  const sections = [];
  const tools = [];
  const ctx = {
    provide: (n, v) => { provided[n] = v; },
    systemPrompt: { section: (s) => sections.push(s) },
    tools: { register: (definition) => { tools.push(definition); return () => {}; } },
  };
  const orch = apply(ctx, {});
  assert.ok(provided.copilotjLeaderOrchestrator);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'copilotjLeader-plan');
  assert.equal(typeof sections[0].text, 'function');
  assert.match(sections[0].text(), /no specialist handlers/);
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'copilotj_leader_orchestrate');
  orch.registerHandler({ id: 'k', role: 'kernel', run: async () => ({ ok: true, value: 'done' }) });
  assert.match(sections[0].text(), /handler k role=kernel/);
  await tools[0].execute({ plan: { steps: [{ id: 'scan', role: 'kernel' }] } }, { signal: new AbortController().signal });
  const state = sections[0].text();
  assert.match(state, /step scan/);
  assert.match(state, /status=succeeded/);
});

function resolveInstalledOrchestrator(ctx) {
  for (const name of ['copilotjLeaderOrchestrator', 'copilotjLeader', 'copilotjLeaderService', 'copilotjOrchestrator']) {
    let service;
    try {
      service = ctx.reflect.get(name);
    } catch {
      service = undefined;
    }
    if (service && typeof service.registerHandler === 'function' && typeof service.executePlan === 'function') return service;
  }
  return null;
}

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'ctx required');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', '真实宿主应提供 reflect 服务');
  // 使用宿主已经安装的实例；不得在已加载 Profile 上再次 apply 同一插件。
  const orch = resolveInstalledOrchestrator(ctx);
  assert.ok(orch, '已安装的 copilotjLeader* 编排服务应可从宿主 reflect 读取');

  assert.equal(typeof ctx.tools?.definitions, 'function', '真实宿主应提供 tools.definitions');
  const definitions = ctx.tools.definitions();
  const tool = definitions.find(
    (definition) =>
      definition &&
      typeof definition.name === 'string' &&
      /(?:copilotj|leader|orchestrat)/i.test(definition.name) &&
      /(?:orchestrat|plan|dispatch|run|leader)/i.test(definition.name),
  );
  assert.ok(tool, '模型可见工具中应存在 leader 编排工具');
  assert.ok(tool.parameters && typeof tool.parameters === 'object', 'leader 编排工具应声明 JSON Schema 参数');
  assert.ok(tool.parameters.properties && tool.parameters.properties.plan, '编排工具应接受 plan 参数');
  assert.ok(tool.parameters.properties.plan.properties?.steps, '编排工具的 plan 参数应接受 steps');

  const uid = globalThis.crypto.randomUUID().slice(0, 8);
  const handlerId = `probe-kernel-${uid}`;
  const calls = [];
  orch.registerHandler({
    id: handlerId,
    role: 'kernel',
    tags: [uid, 'imagej'],
    run: async ({ step, deps }) => {
      calls.push({ step: step.id, deps: { ...deps }, attempt: calls.length + 1 });
      if (calls.length === 1) return { ok: false, reason: 'transient probe failure' };
      return { ok: true, value: 'done:' + step.id };
    },
  });
  try {
    const res = await orch.executePlan(
      { steps: [{ id: 's1', role: 'kernel', tags: [uid], maxAttempts: 2 }] },
      { planId: `native-probe-${uid}` },
    );
    assert.equal(res.status, 'succeeded');
    assert.deepEqual(calls.map((call) => call.step), ['s1', 's1']);
    assert.equal(res.steps[0].handlerId, handlerId);
    assert.equal(res.steps[0].attempts, 2);
    assert.equal(res.outputs.s1, 'done:s1');

    const missing = await orch.executePlan({ steps: [{ id: 's2', role: 'research' }] });
    assert.equal(missing.status, 'failed');
    assert.equal(missing.steps[0].status, 'unrouted');

    let rejected = false;
    try {
      await orch.executePlan({ steps: [] });
    } catch {
      rejected = true;
    }
    assert.equal(rejected, true);

    if (ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function') {
      const assembled = await ctx.systemPrompt.assemble({});
      const texts = (assembled.sections || []).map((s) => (typeof s.text === 'string' ? s.text : '')).join('\n');
      assert.ok(texts.includes(handlerId), '系统提示应反映真实注册的专家处理器');
    }
  } finally {
    try {
      orch.unregisterHandler(handlerId);
    } catch {
      // 注册表随检查 Profile 销毁。
    }
  }
}