// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as orc from './index.mjs';

test('positive', () => {
  const mod = { echo: true, ECG: true };
  const tasks = [{ id: 't1', modalities: ['echo', 'ECG'] }];
  const map = { echo: ['echoAgent'], ECG: ['ecgAgent'] };
  const active = orc.computeActive(mod, tasks, map, true);
  // computeActive 按代理名排序输出（'ecgAgent' < 'echoAgent'），期望值须与之一致
  assert.deepEqual(active, [{ agent: 'ecgAgent', taskId: 't1' }, { agent: 'echoAgent', taskId: 't1' }]);
  const agg = orc.aggregateEvidence([{ agent: 'echoAgent', taskId: 't1', diagnosis: 'EF normal', confidence: 0.9 }, { agent: 'ecgAgent', taskId: 't1', diagnosis: 'ST normal', confidence: 0.85 }]);
  assert.equal(agg.evidence.length, 2);
  assert.ok(Math.abs(agg.evidence.reduce((a, e) => a + e.weight, 0) - 1) < 1e-9);
  assert.ok(agg.annotated.includes('weight'));
  const esc = orc.decideRoute(0.6, 0.4);
  assert.deepEqual(esc, { route: 'manual', escalated: true });
  const auto = orc.decideRoute(0.2, 0.4);
  assert.deepEqual(auto, { route: 'auto', escalated: false });
});

test('negative', () => {
  const mod = {};
  const tasks = [{ id: 't1', modalities: ['echo'] }];
  const active = orc.computeActive(mod, tasks, { echo: ['echoAgent'] }, true);
  assert.deepEqual(active, []);
  assert.equal(orc.hasModality(mod), false);
  assert.equal(orc.hasModality({ echo: false }), false);
  assert.ok(orc.hasModality({ echo: true }));
  const adj = orc.computeWeights([]);
  assert.deepEqual(adj, []);
});

export async function runtimeCheck(ctx, assert) {
  const sessionId = 'med-orch-check-' + globalThis.crypto.randomUUID();
  let handle;
  try {
    const created = await ctx.agents.create({ sessionId, agentOptions: { mode: 'scripted' } });
    handle = created;
    await ctx.systemPrompt.assemble({});
    assert.ok(true);
  } finally {
    if (handle?.dispose) await handle.dispose();
  }
}
