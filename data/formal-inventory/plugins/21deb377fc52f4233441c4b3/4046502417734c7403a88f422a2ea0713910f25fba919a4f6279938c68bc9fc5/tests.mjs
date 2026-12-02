// LOCKED: false
// LOCKED: false
// Frogent MCP 编排扩展的单元测试与插件自检。
//
// - node:test 单测只覆盖纯 Node 的目录/规划/执行机制；
// - runtimeCheck(ctx, assert, meta) 由 DSH 原生自检调用，观察“已安装实例”，
//   因此绝不能在这里再次 apply()（会重复注册 prompt section 与工具）。
//   meta 在原生自检时为空，所以 role 仅在显式提供时才断言。

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  STAGES,
  createCatalog,
  createOrchestrator,
  createOrchestratorTools,
  executePlan,
  listTools,
  planStages,
  registerTool,
  renderCatalog,
  renderPlan,
  selectTool,
  apply,
  inject,
  name,
  PLAN_TOOL,
  ORCHESTRATE_TOOL,
} from './index.mjs';

// ---------- 测试辅助 ----------
function makeStageTool(stageId, capability, calls, behavior = 'ok') {
  return {
    name: `stage-${stageId}`,
    capability,
    description: `${stageId} stage tool`,
    inputSchema: {
      type: 'object',
      properties: { note: { type: 'string' } },
      additionalProperties: true,
    },
    handler: async (input) => {
      calls.push(`stage-${stageId}`);
      if (behavior === 'fail') throw new Error(`${stageId} exploded`);
      return { stage: stageId, depth: (input && input.depth ? input.depth : 0) + 1 };
    },
  };
}

function registerStage(target, stageId, calls, behavior) {
  const stage = STAGES.find((s) => s.id === stageId);
  assert.ok(stage, `unknown stage ${stageId}`);
  const spec = makeStageTool(stageId, stage.capability, calls, behavior);
  return typeof target.registerTool === 'function' ? target.registerTool(spec) : registerTool(target, spec);
}

function fullChainCalls() {
  return [];
}

// ---------- 目录 ----------
test('listTools filters by capability, sorts by name and hides handlers', () => {
  const catalog = createCatalog();
  registerTool(catalog, {
    name: 'z-target',
    capability: 'target',
    description: 'z target',
    inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
    handler: () => 'z',
  });
  registerTool(catalog, { name: 'a-target', capability: 'target', handler: () => 'a' });
  registerTool(catalog, { name: 'm-pocket', capability: 'pocket', handler: () => 'm' });

  const targets = listTools(catalog, 'target');
  assert.deepEqual(targets.map((t) => t.name), ['a-target', 'z-target']);
  assert.equal(targets[1].inputSchema.properties.q.type, 'string');
  assert.equal('handler' in targets[0], false);
  assert.deepEqual(listTools(catalog, 'docking'), []);
  assert.deepEqual(listTools(catalog).map((t) => t.name), ['a-target', 'm-pocket', 'z-target']);
});

test('registerTool rejects duplicates, empty names and non-object schemas', () => {
  const catalog = createCatalog();
  registerTool(catalog, { name: 'tool-a', capability: 'target', handler: () => 1 });
  assert.throws(
    () => registerTool(catalog, { name: 'tool-a', capability: 'target', handler: () => 2 }),
    (error) => error instanceof Error && /duplicate/i.test(error.message),
  );
  assert.throws(
    () => registerTool(catalog, { name: '   ', capability: 'target', handler: () => 1 }),
    (error) => error instanceof TypeError && /name/i.test(error.message),
  );
  assert.throws(
    () => registerTool(catalog, { name: 'tool-b', capability: 'target', inputSchema: [], handler: () => 1 }),
    (error) => error instanceof TypeError && /inputSchema/i.test(error.message),
  );
  assert.equal(catalog.tools.has('tool-a'), true);
});

// ---------- 规划 ----------
test('planStages on an empty catalog plans nothing and explains every skip', () => {
  const plan = planStages(createCatalog(), 'find a lead');
  assert.equal(plan.planned.length, 0);
  assert.equal(plan.skipped.length, STAGES.length);
  assert.deepEqual(plan.skipped[0], { stage: 'target_identification', reason: 'no-tool-for-capability' });
  assert.deepEqual(plan.skipped[1], { stage: 'structure_retrieval', reason: 'dependency-not-planned' });
});

test('planStages only plans dependency-satisfied stages with tools', () => {
  const catalog = createCatalog();
  registerTool(catalog, { name: 'a-target', capability: 'target', handler: () => ({}) });
  registerTool(catalog, { name: 'd-pocket', capability: 'pocket', handler: () => ({}) });
  const plan = planStages(catalog, 'find a lead');
  assert.deepEqual(plan.planned.map((p) => p.stage), ['target_identification']);
  assert.equal(plan.skipped.find((s) => s.stage === 'structure_retrieval').reason, 'no-tool-for-capability');
  assert.equal(plan.skipped.find((s) => s.stage === 'pocket_discovery').reason, 'dependency-not-planned');
});

test('planStages rejects blank goals', () => {
  assert.throws(() => planStages(createCatalog(), '   '), TypeError);
  assert.throws(() => planStages(createCatalog(), ''), TypeError);
  assert.throws(() => planStages(createCatalog(), undefined), TypeError);
});

test('selectTool returns the full entry so handlers stay callable', () => {
  const catalog = createCatalog();
  const handler = () => 'picked';
  registerTool(catalog, { name: 'z-target', capability: 'target', handler: () => 'z' });
  registerTool(catalog, { name: 'a-target', capability: 'target', handler });
  const picked = selectTool(catalog, 'target');
  assert.equal(picked.name, 'a-target');
  assert.equal(typeof picked.handler, 'function');
  assert.equal(picked.handler(), 'picked');
  assert.equal(selectTool(catalog, 'target', 'z-target').name, 'z-target');
  assert.equal(selectTool(catalog, 'docking'), null);
});

// ---------- 执行 ----------
test('executePlan runs the whole chain, cascading outputs and choosing deterministically', async () => {
  const catalog = createCatalog();
  const calls = fullChainCalls();
  for (const stage of STAGES) registerStage(catalog, stage.id, calls);
  registerTool(catalog, { name: 'z-target', capability: 'target', handler: () => ({ stage: 'wrong' }) });

  const plan = planStages(catalog, 'full chain');
  const result = await executePlan(catalog, plan, { seed: 1 }, { timeoutMs: 1000 });

  assert.equal(result.status, 'completed');
  assert.equal(result.steps.length, STAGES.length);
  assert.equal(result.steps[0].tool, 'stage-target_identification');
  assert.equal(result.steps.at(-1).output.depth, STAGES.length);
  assert.equal(result.steps[0].attempts, 1);
  assert.equal(result.failures.length, 0);
  assert.equal(calls.filter((c) => c === 'stage-target_identification').length, 1);
  assert.equal(calls.includes('z-target'), false, 'non-selected candidate must never run');
});

test('executePlan retries a failing stage and records the attempt count', async () => {
  const catalog = createCatalog();
  const calls = [];
  let attempt = 0;
  registerTool(catalog, {
    name: 'flaky-target',
    capability: 'target',
    handler: () => {
      attempt += 1;
      calls.push(`flaky-${attempt}`);
      if (attempt === 1) throw new Error('transient');
      return { stage: 'target_identification', depth: 1 };
    },
  });
  const plan = planStages(catalog, 'retry me');
  const result = await executePlan(catalog, plan, {}, { maxAttempts: 2 });
  assert.equal(result.status, 'completed');
  assert.equal(result.steps[0].attempts, 2);
  assert.deepEqual(calls, ['flaky-1', 'flaky-2']);
});

test('executePlan stops at the first permanently failing stage', async () => {
  const catalog = createCatalog();
  const calls = [];
  registerStage(catalog, 'target_identification', calls);
  registerStage(catalog, 'structure_retrieval', calls, 'fail');
  registerStage(catalog, 'pocket_discovery', calls);
  const plan = planStages(catalog, 'fail early');

  const result = await executePlan(catalog, plan, {}, { maxAttempts: 3 });
  assert.equal(result.status, 'failed');
  assert.equal(result.steps.length, 1);
  assert.equal(result.steps[0].stage, 'target_identification');
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].stage, 'structure_retrieval');
  assert.equal(result.failures[0].reason, 'handler-error');
  assert.equal(calls.filter((c) => c === 'stage-structure_retrieval').length, 3);
  assert.equal(calls.includes('stage-pocket_discovery'), false);
});

test('executePlan classifies timeouts and aborts instead of hanging', async () => {
  const catalog = createCatalog();
  const calls = [];
  registerTool(catalog, {
    name: 'slow-target',
    capability: 'target',
    handler: async () => {
      calls.push('slow');
      await new Promise((resolve) => setTimeout(resolve, 40));
      return { stage: 'target_identification', depth: 1 };
    },
  });
  const plan = planStages(catalog, 'timeout me');
  const timedOut = await executePlan(catalog, plan, {}, { maxAttempts: 1, timeoutMs: 5 });
  assert.equal(timedOut.status, 'failed');
  assert.equal(timedOut.failures[0].reason, 'timeout');

  const aborted = new AbortController();
  aborted.abort();
  const abortedResult = await executePlan(catalog, plan, {}, { maxAttempts: 1, signal: aborted.signal });
  assert.equal(abortedResult.status, 'failed');
  assert.equal(abortedResult.failures[0].reason, 'aborted');
  assert.equal(abortedResult.steps.length, 0);
});

test('executePlan dedupes identical tool calls but keeps cascaded calls distinct', async () => {
  const catalog = createCatalog();
  let calls = 0;
  registerTool(catalog, {
    name: 'echo-target',
    capability: 'target',
    handler: (input) => {
      calls += 1;
      return input;
    },
  });
  const identical = { goal: 'dedupe', planned: [
    { stage: 'target_identification', capability: 'target' },
    { stage: 'target_identification', capability: 'target' },
  ], skipped: [] };
  const deduped = await executePlan(catalog, identical, { seed: 'same' }, { maxAttempts: 1 });
  assert.equal(calls, 1);
  assert.equal(deduped.steps.length, 1);
  assert.equal(deduped.deduped.length, 1);
  assert.equal(deduped.deduped[0].dedupeOf, 'target_identification');

  calls = 0;
  registerTool(catalog, {
    name: 'bump-target',
    capability: 'target',
    handler: (input) => {
      calls += 1;
      return { ...input, depth: (input.depth || 0) + 1 };
    },
  });
  const cascading = { goal: 'cascade', planned: [
    { stage: 'target_identification', capability: 'target' },
    { stage: 'target_identification', capability: 'target' },
  ], skipped: [] };
  const changed = await executePlan(catalog, cascading, { seed: 'first' }, { maxAttempts: 1 });
  assert.equal(calls, 2, 'a changed payload is a different call, not a duplicate');
  assert.equal(changed.deduped.length, 0);
  assert.equal(changed.steps[1].output.depth, 2);
});

test('executePlan validates plans and options', async () => {
  const catalog = createCatalog();
  await assert.rejects(() => executePlan(catalog, {}, {}), TypeError);
  await assert.rejects(() => executePlan(catalog, { planned: [{ capability: 'target' }] }, {}), TypeError);
  await assert.rejects(() => executePlan(catalog, { planned: [] }, {}, { maxAttempts: 0 }), RangeError);
  await assert.rejects(() => executePlan(catalog, { planned: [] }, {}, { timeoutMs: -1 }), RangeError);
});

test('executePlan reports tool-missing when the catalog lost the capability', async () => {
  const catalog = createCatalog();
  registerStage(catalog, 'target_identification', []);
  const plan = planStages(catalog, 'lose the tool');
  catalog.tools.delete('stage-target_identification');
  const result = await executePlan(catalog, plan, {}, { maxAttempts: 1 });
  assert.equal(result.status, 'failed');
  assert.equal(result.failures[0].reason, 'tool-missing');
});

test('run falls back to best-effort execution when no dependency chain is complete', async () => {
  const { service } = createOrchestrator();
  let calls = 0;
  service.registerTool({
    name: 'slow-pocket',
    capability: 'pocket',
    handler: async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 40));
      return { pocket: 'P1' };
    },
  });
  assert.equal(service.plan('只有口袋工具').planned.length, 0, '严格依赖计划必须保持为空');
  const timedOut = await service.run('只有口袋工具', {}, { maxAttempts: 1, timeoutMs: 5 });
  assert.equal(timedOut.status, 'failed');
  assert.equal(timedOut.failures[0].reason, 'timeout');
  assert.equal(timedOut.steps.length, 0);
  assert.equal(calls, 1, '可用能力必须被真实调用');

  const completed = await service.run('只有口袋工具', {}, { maxAttempts: 1, timeoutMs: 500 });
  assert.equal(completed.status, 'completed');
  assert.equal(completed.steps[0].stage, 'pocket_discovery');
  assert.equal(completed.steps[0].output.pocket, 'P1');
  assert.match(renderPlan(createOrchestrator().catalog, null), /no plan yet/);
});

// ---------- 服务 / prompt ----------
test('orchestrator service exposes plan/run/getRun and stores the executed plan', async () => {
  const { service } = createOrchestrator();
  const calls = [];
  registerStage(service, 'target_identification', calls);
  registerStage(service, 'structure_retrieval', calls);

  const plan = service.plan('two stages');
  assert.deepEqual(plan.planned.map((p) => p.stage), ['target_identification', 'structure_retrieval']);
  assert.equal(service.listTools('target').length, 1, 'listTools stays a handler-free projection');

  const run = await service.run('two stages', { seed: 2 }, { maxAttempts: 1 });
  assert.equal(run.status, 'completed');
  assert.equal(run.steps.length, 2);
  const stored = service.getRun(run.runId);
  assert.equal(stored.plan.planned.length, 2);
  assert.equal(stored.goal, 'two stages');
  assert.equal(service.getRun('missing-run'), null);
});

test('service.run accepts an explicit plan so dedupe is reachable publicly', async () => {
  const { service } = createOrchestrator();
  let calls = 0;
  service.registerTool({
    name: 'echo-target',
    capability: 'target',
    handler: (input) => {
      calls += 1;
      return input;
    },
  });
  const run = await service.run('explicit', { seed: 'x' }, {
    maxAttempts: 1,
    plan: {
      goal: 'explicit',
      planned: [
        { stage: 'target_identification', capability: 'target' },
        { stage: 'target_identification', capability: 'target' },
      ],
      skipped: [],
    },
  });
  assert.equal(run.status, 'completed');
  assert.equal(calls, 1);
  assert.equal(run.deduped.length, 1);
  assert.equal(run.plan.planned.length, 2);
});

test('renderCatalog and renderPlan reflect the live catalog', async () => {
  const orchestrator = createOrchestrator();
  assert.match(renderCatalog(orchestrator.catalog), /\(empty\)/);
  assert.match(renderPlan(orchestrator.catalog, null), /no plan yet/);

  orchestrator.service.registerTool({ name: 'probe-target-xyz', capability: 'target', handler: () => ({}) });
  assert.match(renderCatalog(orchestrator.catalog), /probe-target-xyz/);
  orchestrator.service.plan('inspect me');
  const planText = renderPlan(orchestrator.catalog, 'inspect me');
  assert.match(planText, /target_identification/);
  assert.match(planText, /probe-target-xyz/);

  await orchestrator.service.run('inspect me', {}, { maxAttempts: 1 });
  orchestrator.service.unregisterTool('probe-target-xyz');
  assert.doesNotMatch(renderCatalog(orchestrator.catalog), /probe-target-xyz/);
  const after = renderPlan(orchestrator.catalog, 'inspect me');
  assert.doesNotMatch(after, /probe-target-xyz/);
  assert.match(after, /no-tool-for-capability/);
});

test('orchestrator tools expose JSON-Schema parameters and real execution', async () => {
  const { service } = createOrchestrator();
  const calls = [];
  registerStage(service, 'target_identification', calls);
  registerStage(service, 'structure_retrieval', calls);

  const tools = createOrchestratorTools(service);
  assert.deepEqual(tools.map((t) => t.name), [PLAN_TOOL, ORCHESTRATE_TOOL]);
  for (const definition of tools) {
    assert.equal(definition.parameters.type, 'object');
    assert.equal(typeof definition.execute, 'function');
    const rendered = definition.output.render({}, { ok: true });
    assert.equal(rendered[0].type, 'text');
    assert.match(rendered[0].text, /"ok": true/);
  }

  const planned = await tools[0].execute({ goal: 'tool plan' });
  assert.equal(planned.planned.length, 2);

  const aborter = new AbortController();
  const run = await tools[1].execute({ goal: 'tool run', input: { seed: 3 }, maxAttempts: 1 }, { signal: aborter.signal });
  assert.equal(run.status, 'completed');
  assert.equal(run.steps.length, 2);
  assert.equal(run.steps[0].attempts, 1);
  await assert.rejects(() => tools[0].execute({ goal: '   ' }), TypeError);
  await assert.rejects(() => tools[1].execute({ goal: 'x', maxAttempts: 1.5 }), RangeError);
});

test('plugin declares its extension scope and injects prefixed prompt sections', async () => {
  assert.equal(name, 'frogent-mcp-orchestrator');
  assert.deepEqual(inject, ['systemPrompt', 'tools']);

  const ctx = createFakeContext();
  const service = apply(ctx, {});
  assert.equal(typeof service.plan, 'function');
  assert.equal(typeof ctx.reflect.get('frogentMcpOrchestrator').run, 'function');
  assert.ok(ctx.tools.get(PLAN_TOOL));
  assert.ok(ctx.tools.get(ORCHESTRATE_TOOL));

  const names = ctx.systemPrompt.sections.map((s) => s.name);
  assert.equal(new Set(names).size, names.length, 'prompt section names must stay unique');
  const prefixed = names.filter((n) => n.startsWith('frogentMcpOrchestrator/'));
  assert.deepEqual(prefixed, ['frogentMcpOrchestrator/catalog', 'frogentMcpOrchestrator/plan']);

  service.registerTool({ name: 'probe-target-abc', capability: 'target', handler: () => ({}) });
  const catalogAssembly = await ctx.systemPrompt.assemble({});
  const catalogText = catalogAssembly.sections
    .filter((s) => s.name.startsWith('frogentMcpOrchestrator/'))
    .map((s) => s.text)
    .join('\n');
  assert.match(catalogText, /probe-target-abc/);
});

test('apply registers exactly one orchestrator service and no duplicate tools', () => {
  const ctx = createFakeContext();
  apply(ctx, {});
  const before = ctx.provided.length;
  apply(ctx, {});
  assert.equal(ctx.provided.length, before + 1);
  assert.equal(ctx.tools.registered.size, 2);
});

// ---------- 原生自检 ----------
/**
 * 由 DSH 原生自检调用：断言已安装实例的真实机制。
 * 只使用 ctx 上的服务/工具/prompt，不调用 apply，不新增模块级状态。
 */
export async function runtimeCheck(ctx, check, meta = {}) {
  const { entryId, role } = meta || {};
  let assertions = 0;
  let current = 'start';
  const ok = (value, message) => {
    assertions += 1;
    current = message;
    check.ok(Boolean(value), message);
  };
  const equal = (actual, expected, message) => {
    assertions += 1;
    current = message;
    check.equal(actual, expected, message);
  };

  if (role !== undefined) equal(role, 'orchestration', 'plugin is used in the orchestration role');

  const service = ctx.reflect.get('frogentMcpOrchestrator');
  ok(service, 'orchestrator service is provided by the installed plugin');
  for (const method of ['registerTool', 'unregisterTool', 'listTools', 'plan', 'run', 'getRun']) {
    equal(typeof service[method], 'function', `service.${method} is callable`);
  }

  const registered = [];
  try {
    service.registerTool({
      name: 'runtime-target-probe',
      capability: 'target',
      description: 'runtime probe target',
      handler: async (input) => ({ stage: 'target_identification', depth: (input.depth || 0) + 1 }),
    });
    registered.push('runtime-target-probe');
    service.registerTool({
      name: 'runtime-structure-probe',
      capability: 'structure',
      description: 'runtime probe structure',
      handler: async (input) => ({ stage: 'structure_retrieval', depth: (input.depth || 0) + 1 }),
    });
    registered.push('runtime-structure-probe');

    const listed = service.listTools('structure');
    equal(listed.length, 1, 'listTools filters by capability');
    equal(listed[0].name, 'runtime-structure-probe', 'listTools returns the registered tool name');
    equal('handler' in listed[0], false, 'public catalog projection hides handlers');
    equal('inputSchema' in listed[0], true, 'public catalog projection keeps input schemas');

    const planned = service.plan('runtime plan goal');
    equal(planned.planned.length, 2, 'planning uses the installed catalog');
    equal(planned.planned[0].stage, 'target_identification', 'first planned stage is target identification');

    const run = await service.run('runtime plan goal', { depth: 0 }, { maxAttempts: 1, timeoutMs: 1000 });
    equal(run.status, 'completed', 'execution loop completes a satisfied plan');
    equal(run.steps.length, 2, 'every planned stage produced a step');
    equal(run.steps[1].output.depth, 2, 'stage outputs cascade into the next stage');
    equal(run.steps[0].tool, 'runtime-target-probe', 'deterministic selection picks the sorted tool');

    const stored = service.getRun(run.runId);
    ok(stored && stored.goal === 'runtime plan goal', 'executed run is retrievable via getRun');

    const surface = ctx.tools && typeof ctx.tools.get === 'function' ? ctx.tools.get(PLAN_TOOL) : null;
    ok(surface, 'model-visible planning tool is registered');
    equal(surface.parameters.type, 'object', 'model-visible tool declares JSON-Schema parameters');
    const toolPlan = await surface.execute({ goal: 'runtime tool goal' });
    ok(Array.isArray(toolPlan.planned) && toolPlan.planned.length === 2, 'model-visible tool drives the same plan');

    const orchestrate = ctx.tools.get(ORCHESTRATE_TOOL);
    ok(orchestrate, 'model-visible orchestration tool is registered');
    const toolRun = await orchestrate.execute({ goal: 'runtime tool goal', maxAttempts: 1 }, { signal: new AbortController().signal });
    equal(toolRun.status, 'completed', 'model-visible orchestration tool drives the same execution loop');

    const assembled = await ctx.systemPrompt.assemble({});
    const sections = (assembled.sections || [])
      .filter((section) => typeof section.name === 'string' && section.name.startsWith('frogentMcpOrchestrator/'));
    ok(sections.length >= 2, 'plugin injects prefixed prompt sections');
    const text = sections.map((section) => section.text).join('\n');
    ok(text.includes('runtime-target-probe'), 'catalog section reflects registered tools');
    ok(text.includes('target_identification'), 'plan section reflects the current plan');
    ok(text.includes('runtime-structure-probe'), 'plan section names the selected tool');

    service.unregisterTool('runtime-structure-probe');
    registered.pop();
    const reassembled = await ctx.systemPrompt.assemble({});
    const refreshed = (reassembled.sections || [])
      .filter((section) => typeof section.name === 'string' && section.name.startsWith('frogentMcpOrchestrator/'))
      .map((section) => section.text)
      .join('\n');
    ok(!refreshed.includes('runtime-structure-probe'), 'prompt text follows catalog changes');
    ok(refreshed.includes('no-tool-for-capability'), 'plan section reports the lost capability');
  } catch (error) {
    throw new Error(`runtimeCheck failed at "${current}" (entryId=${entryId ?? 'n/a'}): ${error && error.message}`);
  } finally {
    for (const toolName of registered) {
      try {
        service.unregisterTool(toolName);
      } catch {
        // 清理失败不应掩盖真实断言结果。
      }
    }
  }

  check.ok(assertions > 0, 'runtimeCheck asserted the installed plugin behavior');
  return { assertions };
}

// ---------- 本地自检用的最小 ctx ----------
function createFakeContext() {
  const sections = [];
  const provided = [];
  const registered = new Map();
  const ctx = {
    provided,
    systemPrompt: {
      sections,
      section(definition) {
        sections.push(definition);
      },
      async assemble() {
        return {
          sections: sections.map((section) => ({
            name: section.name,
            text: typeof section.text === 'function' ? section.text() : section.text,
          })),
          contexts: [],
        };
      },
    },
    tools: {
      registered,
      register(definition) {
        registered.set(definition.name, definition);
      },
      get(toolName) {
        return registered.get(toolName) ?? null;
      },
      list() {
        return [...registered.values()];
      },
    },
    provide(serviceName, value) {
      provided.push({ serviceName, value });
      ctx.reflect.services.set(serviceName, value);
    },
    reflect: {
      services: new Map(),
      get(serviceName) {
        return ctx.reflect.services.get(serviceName);
      },
    },
  };
  return ctx;
}

test('runtimeCheck observes the installed instance without re-applying the plugin', async () => {
  const ctx = createFakeContext();
  apply(ctx, {});
  let assertions = 0;
  const check = {
    ok(value, message) {
      assertions += 1;
      assert.ok(value, message);
    },
    equal(actual, expected, message) {
      assertions += 1;
      assert.equal(actual, expected, message);
    },
  };
  const result = await runtimeCheck(ctx, check, {});
  assert.ok(result.assertions > 10);
  assert.equal(assertions, result.assertions + 1, 'runtimeCheck must count its own assertions');
  assert.equal(ctx.systemPrompt.sections.length, 2, 'runtimeCheck must not register extra prompt sections');
});