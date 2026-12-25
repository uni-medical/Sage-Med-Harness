// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { detechCycle, compileExecutionGraph, schedualGraph, apply, name, inject } from './index.mjs';

test('positive', () => {
  const graph = compileExecutionGraph(
    { type: 'routing-action', action: true, agents: ['dic-270-fake', 'epi-269-fake'] },
    ['dic-270-fake', 'epi-269-fake']
  );
  assert.equal(graph.enabled, true);
  assert.equal(graph.nodes.length, 3);
  assert.equal(detechCycle(graph.nodes, graph.edges), null);
  const sch = schedualGraph(graph);
  assert.equal(sch.ok, true);
  assert.equal(sch.order[0], 'orches');
  assert.equal(sch.order.length, 3);
  assert.ok(sch.totalBoundMs <= graph.budgetMs);
});

test('negative', () => {
  const ra = { type: 'routing-action', action: false, agents: ['x'] };
  const graph = compileExecutionGraph(ra, ['x']);
  assert.equal(graph.enabled, false);
  // 无环图不触发派发
  const graph2 = compileExecutionGraph({ type: 'routing-action', action: false }, ['x']);
  assert.equal(graph2.enabled, false);
  assert.equal(graph2.reason, 'no-hitting-routing-action');
});

test('cycle-detection', () => {
  const nodes = ['a', 'b', 'c'];
  const edges = [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }, { from: 'c', to: 'a' }];
  const c = detechCycle(nodes, edges);
  assert.ok(Array.isArray(c));
  assert.equal(c[0], 'a');
  assert.equal(c[c.length - 1], 'a');
});

test('compiled-graph-strict-tiers', () => {
  const graph = compileExecutionGraph(
    { type: 'routing-action', action: true, agents: ['doc-270'] },
    ['doc-270']
  );
  assert.equal(graph.enabled, true);
  assert.equal(graph.tiers.orches, 0);
  assert.equal(graph.tiers['doc-270'], 1);
  // 所有边仅从 orches 出发（严格层级）
  for (const e of graph.edges) assert.equal(e.from, 'orches');
});

test('unknown-agent-denied', () => {
  const graph = compileExecutionGraph(
    { type: 'routing-action', action: true, agents: ['missing-agent'] },
    ['doc-270']
  );
  assert.equal(graph.enabled, false);
  assert.ok(graph.reason.startsWith('unknown-agent:'));
});

export async function runtimeCheck(ctx, assert) {
  // 真实宿主探测：验证注册名称与无副作用挂载
  assert.equal(name, 'amarnet-deterministic-execution-graph');
  assert.ok(Array.isArray(inject));
  // 验证系统提示段落已注入带前缀约束
  const prompt = await ctx.systemPrompt.assemble({});
  const text = typeof prompt === 'string' ? prompt : JSON.stringify(prompt);
  assert.ok(text.includes('执行约束') || text.includes('deteministic'), 'expected plugin constraint section in prompt');
}
