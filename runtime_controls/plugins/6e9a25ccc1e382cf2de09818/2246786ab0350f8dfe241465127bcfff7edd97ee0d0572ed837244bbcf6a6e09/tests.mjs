// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  topoSort,
  selectCandidates,
  closeOverDependencies,
  buildPlan,
  checkInputFormats,
  summarize,
  listRecords,
  createOrchestrator,
  createOrchestrationTool,
  ORCHESTRATOR_TOOL_NAME,
  apply,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'scitoolkg-orchestrator');
  assert.deepEqual(inject, ['systemPrompt', 'tools']);
});

test('topoSort orders dependencies before dependents', () => {
  const nodes = [
    { name: 'b', requires: ['a'] },
    { name: 'a', requires: [] },
    { name: 'c', requires: ['b'] },
  ];
  const { order, cycles } = topoSort(nodes);
  assert.deepEqual(order, ['a', 'b', 'c']);
  assert.deepEqual(cycles, []);
});

test('topoSort detects cycles', () => {
  const nodes = [
    { name: 'a', requires: ['b'] },
    { name: 'b', requires: ['a'] },
  ];
  const { order, cycles } = topoSort(nodes);
  assert.equal(order.length, 0);
  assert.equal(cycles.length, 1);
  assert.deepEqual(cycles[0], ['a', 'b']);
});

test('topoSort rejects duplicate and unknown dependency', () => {
  assert.throws(() => topoSort([{ name: 'a' }, { name: 'a' }]), /duplicate/);
  assert.throws(() => topoSort([{ name: 'a', requires: ['zzz'] }]), /unknown dependency/);
});

test('selectCandidates scores name hits above format hits', () => {
  const nodes = [
    { name: 'SmilesToCas', inputs: ['smiles'], outputs: ['cas'] },
    { name: 'CasToPrice', inputs: ['cas'], outputs: ['price'] },
  ];
  const picked = selectCandidates('convert smiles to cas', nodes);
  assert.equal(picked[0], 'SmilesToCas');
});

test('selectCandidates matches namespace-local names and returns empty for unrelated queries', () => {
  const nodes = [
    { name: 'check:StepA', inputs: ['raw'], outputs: ['smiles'] },
    { name: 'check:StepB', inputs: ['cas'], outputs: ['report'] },
    { name: 'check:CityWeather', inputs: ['city'], outputs: ['forecast'] },
  ];
  assert.deepEqual(selectCandidates('stepa then stepb', nodes), ['check:StepA', 'check:StepB']);
  assert.deepEqual(selectCandidates('weather forecast', nodes), ['check:CityWeather']);
  assert.deepEqual(selectCandidates('nothing about this query', nodes.filter((n) => n.name !== 'check:CityWeather')), []);
});

test('closeOverDependencies pulls transitive requires', () => {
  const nodes = [
    { name: 'a', requires: [] },
    { name: 'b', requires: ['a'] },
    { name: 'c', requires: ['b'] },
  ];
  assert.deepEqual(closeOverDependencies(['c'], nodes), ['a', 'b', 'c']);
});

test('buildPlan produces ordered chain with inputFrom', () => {
  const nodes = [
    { name: 'MofToSmiles', inputs: ['cif'], outputs: ['smiles'], requires: [] },
    { name: 'SmilesToCas', inputs: ['smiles'], outputs: ['cas'], requires: ['MofToSmiles'] },
    { name: 'CasToPrice', inputs: ['cas'], outputs: ['price'], requires: ['SmilesToCas'] },
  ];
  const plan = buildPlan('mof to smiles then smiles to cas then cas to price', nodes);
  assert.equal(plan.reason, 'ok');
  assert.deepEqual(plan.chain.map((s) => s.tool), ['MofToSmiles', 'SmilesToCas', 'CasToPrice']);
  assert.equal(plan.chain[0].inputFrom, 'user');
  assert.equal(plan.chain[1].inputFrom, 'MofToSmiles');
  assert.equal(plan.chain[2].inputFrom, 'SmilesToCas');
});

test('buildPlan reports no candidates', () => {
  const plan = buildPlan('nothing relevant', [{ name: 'X', inputs: [], outputs: [] }]);
  assert.equal(plan.reason, 'no-candidate-tools');
  assert.deepEqual(plan.chain, []);
});

test('buildPlan reports dependency cycles instead of ordering them', () => {
  const nodes = [
    { name: 'A', inputs: [], outputs: [], requires: ['B'] },
    { name: 'B', inputs: [], outputs: [], requires: ['A'] },
  ];
  const plan = buildPlan('a then b', nodes);
  assert.equal(plan.reason, 'dependency-cycle');
  assert.deepEqual(plan.chain, []);
  assert.equal(plan.cycles.length, 1);
});

test('checkInputFormats reports missing formats', () => {
  const step = { expectedInput: ['smiles', 'cas'] };
  assert.deepEqual(checkInputFormats(step, ['smiles']), { ok: false, missing: ['cas'] });
  assert.deepEqual(checkInputFormats(step, ['SMILES', 'CAS']), { ok: true, missing: [] });
});

test('summarize counts successes and failures', () => {
  const s = summarize([
    { step: 0, tool: 'a', ok: true, output: 1 },
    { step: 1, tool: 'b', ok: false, error: 'boom' },
  ]);
  assert.equal(s.total, 2);
  assert.equal(s.succeeded, 1);
  assert.equal(s.failed, 1);
  assert.equal(s.completed, false);
  assert.equal(s.failures[0].tool, 'b');
});

test('summarize and listRecords accept the step record map', () => {
  const records = { 0: { step: 0, tool: 'a', ok: true, output: 1 }, 1: { step: 1, tool: 'b', ok: false, error: 'boom' }, length: 1 };
  assert.deepEqual(listRecords(records).map((r) => r.tool), ['a', 'b']);
  const s = summarize(records);
  assert.equal(s.total, 2);
  assert.equal(s.succeeded, 1);
  assert.equal(s.failed, 1);
  assert.equal(s.completed, false);
});

test('orchestrator executes chain and passes outputs forward', async () => {
  const o = createOrchestrator();
  o.registerTool({ name: 'Double', inputs: ['num'], outputs: ['num'], run: (x) => x * 2 });
  o.registerTool({ name: 'AddOne', inputs: ['num'], outputs: ['num'], requires: ['Double'], run: (x) => x + 1 });
  const p = o.plan('double then addone');
  assert.equal(p.reason, 'ok');
  const res = await o.execute(p.runId, 5);
  assert.equal(res.summary.completed, true);
  assert.equal(res.records[0].output, 10);
  assert.equal(res.records[1].output, 11);
});

test('orchestrator executes a chain from a plain scalar user input', async () => {
  const o = createOrchestrator();
  const calls = [];
  o.registerTool({ name: 'Double', inputs: ['num'], outputs: ['num'], run: (x) => { calls.push(x); return x * 2; } });
  o.registerTool({ name: 'AddOne', inputs: ['num'], outputs: ['num'], requires: ['Double'], run: (x) => { calls.push(x); return x + 1; } });
  const p = o.plan('double then addone');
  const res = await o.execute(p.runId, 7);
  assert.equal(res.summary.completed, true, 'a scalar head input must be executable without format metadata');
  assert.deepEqual(calls, [7, 14], 'the dependent step receives the previous output');
});

test('orchestrator rejects an explicit user format mismatch before running tools', async () => {
  const o = createOrchestrator();
  const calls = [];
  o.registerTool({ name: 'InChIKeyToSMILES', inputs: ['inchikey'], outputs: ['smiles'], run: (x) => { calls.push(x); return 'CCO'; } });
  const p = o.plan('inchikey');
  const res = await o.execute(p.runId, { formats: ['cas'], value: '77-92-9' });
  assert.equal(res.summary.completed, false);
  assert.equal(res.summary.failed, 1);
  assert.match(res.records[0].error, /input-format-mismatch/);
  assert.match(res.records[0].error, /inchikey/);
  assert.equal(calls.length, 0, 'no tool may run after a head format mismatch');
});

test('orchestrator stops on a cross-step input/output format mismatch', async () => {
  const o = createOrchestrator();
  const calls = [];
  o.registerTool({ name: 'StepA', inputs: ['raw'], outputs: ['smiles'], run: (x) => { calls.push('StepA'); return { smiles: 'CCO', formats: ['smiles'] }; } });
  o.registerTool({ name: 'StepB', inputs: ['cas'], outputs: ['report'], requires: ['StepA'], run: () => { calls.push('StepB'); return { report: 'ran' }; } });
  const p = o.plan('stepa then stepb');
  assert.equal(p.reason, 'ok');
  const res = await o.execute(p.runId, { formats: ['raw'], value: 'sample' });
  assert.equal(res.summary.completed, false, 'a downstream format mismatch must not be reported as success');
  assert.equal(res.records.length, 1, 'only the actually executed step is counted');
  assert.equal(res.records[0].tool, 'StepA');
  assert.match(String(res.records[1].error), /input-format-mismatch/, 'the failing step keeps its structured error');
  assert.match(String(res.records[1].error), /cas/, 'the error names the missing format');
  assert.deepEqual(calls, ['StepA'], 'the incompatible step must not execute');
});

test('orchestrator stops on tool error and reports it', async () => {
  const o = createOrchestrator();
  o.registerTool({ name: 'Boom', inputs: [], outputs: [], run: () => { throw new Error('kaboom'); } });
  const p = o.plan('boom');
  const res = await o.execute(p.runId, null);
  assert.equal(res.summary.completed, false);
  assert.match(res.records[0].error, /kaboom/);
  assert.equal(res.records.length, 1);
  assert.equal(res.summary.failures[0].tool, 'Boom');
});

test('orchestrator rejects unknown runId and duplicate tool', async () => {
  const o = createOrchestrator();
  await assert.rejects(() => o.execute('nope', 1), /unknown runId/);
  o.registerTool({ name: 'T', inputs: [], outputs: [], run: () => 1 });
  assert.throws(() => o.registerTool({ name: 'T', inputs: [], outputs: [], run: () => 1 }), /already registered/);
});

test('apply provides prefixed service and prompt context', () => {
  const provided = {};
  const contexts = [];
  const registered = [];
  const ctx = {
    provide: (k, v) => { provided[k] = v; },
    systemPrompt: { context: (c) => contexts.push(c) },
    tools: { register: (def) => registered.push(def) },
  };
  const svc = apply(ctx, {});
  assert.ok(provided.scitoolkgOrchestrator);
  assert.equal(provided.scitoolkgOrchestrator, svc);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, 'scitoolkg-plan-chain');
  assert.match(contexts[0].text, /scitoolkgOrchestrator\.plan/);
  assert.equal(registered.length, 1);
  assert.equal(registered[0].name, ORCHESTRATOR_TOOL_NAME);
});

test('model-visible orchestration tool drives the real service', async () => {
  const svc = createOrchestrator();
  svc.registerTool({ name: 'Double', inputs: ['num'], outputs: ['num'], run: (x) => x * 2 });
  svc.registerTool({ name: 'AddOne', inputs: ['num'], outputs: ['num'], requires: ['Double'], run: (x) => x + 1 });
  const def = createOrchestrationTool(svc);
  assert.equal(def.name, ORCHESTRATOR_TOOL_NAME);
  assert.match(def.name, /scitoolkg|orchestrat/i);
  assert.equal(def.output.schema.type, 'object');
  const signal = new AbortController().signal;

  const planned = await def.execute({ action: 'plan', query: 'double then addone' }, { signal });
  assert.equal(planned.reason, 'ok');
  assert.deepEqual(planned.chain.map((s) => s.tool), ['Double', 'AddOne']);

  const ran = await def.execute({ action: 'execute', runId: planned.runId, input: 7 }, { signal });
  assert.equal(ran.summary.completed, true);
  assert.equal(ran.records[0].output, 14);
  assert.equal(ran.records[1].output, 15);

  const reported = await def.execute({ action: 'summary', runId: planned.runId }, { signal });
  assert.equal(reported.summary.succeeded, 2);
  await assert.rejects(() => def.execute({ action: 'unknown' }, { signal }), /action must be one of/);
});

/**
 * 真实 DSH Profile 自检：宿主已经 apply 本插件，这里只读取当前实例的真实服务，
 * 不重新 apply、不使用 fake ctx，也不退回到别的默认实例。
 */
export async function runtimeCheck(ctx, assert) {
  const svc = ctx.reflect && typeof ctx.reflect.get === 'function'
    ? ctx.reflect.get('scitoolkgOrchestrator')
    : ctx.scitoolkgOrchestrator;
  assert.ok(svc, 'the live profile must publish scitoolkgOrchestrator');

  const ensure = (def) => {
    if (!svc.listTools().some((tool) => tool.name === def.name)) svc.registerTool(def);
  };
  ensure({ name: 'plugin-check:Double', inputs: ['num'], outputs: ['num'], requires: [], run: (x) => x * 2 });
  ensure({ name: 'plugin-check:AddOne', inputs: ['num'], outputs: ['num'], requires: ['plugin-check:Double'], run: (x) => x + 1 });

  const nodes = svc.listTools();
  const doubleNode = nodes.find((tool) => tool.name === 'plugin-check:Double');
  assert.ok(doubleNode, 'registerTool must publish the registered tool node');
  assert.deepEqual(doubleNode.requires, []);

  const plan = svc.plan('double then addone');
  assert.equal(plan.reason, 'ok');
  assert.deepEqual(plan.chain.map((s) => s.tool), ['plugin-check:Double', 'plugin-check:AddOne']);
  assert.equal(plan.chain[0].inputFrom, 'user');
  assert.equal(plan.chain[1].inputFrom, 'plugin-check:Double');

  const run = await svc.execute(plan.runId, 7);
  assert.equal(run.summary.completed, true, 'a plain scalar head input must be executable');
  assert.equal(run.summary.total, 2);
  assert.equal(run.records[0].output, 14);
  assert.equal(run.records[1].output, 15);
  assert.equal(svc.getRun(plan.runId).records.length, 2);

  const explicit = await svc.execute(svc.plan('double then addone').runId, { formats: ['raw'], value: 1 });
  assert.equal(explicit.summary.completed, false);
  assert.match(String(explicit.records[0].error), /input-format-mismatch/);

  ensure({ name: 'plugin-check:StepA', inputs: ['raw'], outputs: ['smiles'], requires: [], run: () => ({ smiles: 'CCO', formats: ['smiles'] }) });
  ensure({ name: 'plugin-check:StepB', inputs: ['cas'], outputs: ['report'], requires: ['plugin-check:StepA'], run: () => ({ report: 'ran' }) });
  const crossPlan = svc.plan('stepa then stepb');
  assert.equal(crossPlan.reason, 'ok');
  const cross = await svc.execute(crossPlan.runId, { formats: ['raw'], value: 'sample' });
  assert.equal(cross.summary.completed, false, 'cross-step input/output mismatch must fail');
  assert.equal(cross.records.length, 1, 'execution stops at the incompatible step');
  assert.match(String(cross.records[1].error), /input-format-mismatch/);

  const toolDefinition = ctx.tools.definitions().find((definition) => definition.name === ORCHESTRATOR_TOOL_NAME);
  assert.ok(toolDefinition, 'the model-visible orchestration tool must be registered on the real host');
  const signal = new AbortController().signal;
  const toolPlan = await toolDefinition.execute({ action: 'plan', query: 'double then addone' }, { signal });
  assert.equal(toolPlan.reason, 'ok');
  const toolRun = await toolDefinition.execute({ action: 'execute', runId: toolPlan.runId, input: 7 }, { signal });
  assert.equal(toolRun.summary.completed, true, 'the model-visible tool must drive the live service');
  assert.equal(toolRun.records[1].output, 15);

  const assembled = await ctx.systemPrompt.assemble({});
  const contexts = Array.isArray(assembled && assembled.contexts) ? assembled.contexts : [];
  const protocol = contexts.find((entry) => entry.name === 'scitoolkg-plan-chain');
  assert.ok(protocol, 'the plan-chain prompt context must be assembled');
  assert.ok(protocol.text.includes('scitoolkgOrchestrator.plan'));
  assert.ok(protocol.text.includes('scitoolkgOrchestrator.execute'));
}