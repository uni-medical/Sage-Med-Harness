// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
/**
 * 本地单元测试只用导出的纯函数；以下按导出名导入。
 */
import {
  name, inject, __normaliseConfig, __validateGraph, __signalsFromEvent, __applyRepairPolicy, __buildPatchedGraph, __determineRepairAction,
} from './index.mjs';

test('positive', () => {
  const cfg = __normaliseConfig({ maxRepairRounds: 2, repairBudget: 3 });
  assert.equal(cfg.maxRepairRounds, 2);
  const g = __validateGraph({ nodes: [{ id: 'A', role: 'researcher' }, { id: 'B', role: 'writer' }], edges: [{ id: 'e1', from: 'A', to: 'B' }] });
  const repaired = __applyRepairPolicy(g, { kind: 'retry_node', nodeId: 'A' }, cfg.maxRepairPoliciesPerRound);
  assert.equal(repaired.nodes.find(n => n.id === 'A').retries, 1);
  const action = __determineRepairAction({ needed: true, repaieRequied: 'FAIL', utilRepairbudget: 3, repairRounds: 0, maxRepairRounds: 2 });
  assert.equal(action, 'repair');
  const built = __buildPatchedGraph(g, { nodeId: 'A' }, [{ kind: 'retry_node', nodeId: 'A' }], { maxRepairPoliciesPerRound: 2 });
  assert.equal(built.nodes.find(n => n.id === 'A').retries, 1);
});

test('negative', () => {
  const cfg = __normaliseConfig({ maxRepairRounds: 0, repairBudget: 0 });
  assert.equal(cfg.maxRepairRounds, 0);
  assert.equal(cfg.repairBudget, 0);
  const okEvent = __signalsFromEvent({ type: 'step/end', data: { stepId: 's-ok', ok: true, verdict: 'PASS' } }, __normaliseConfig({}), {});
  assert.equal(okEvent.repaieRequied, null);
  const action = __determineRepairAction({ needed: false, utilRepairbudget: 1, repairRounds: 0, maxRepairRounds: 2 });
  assert.equal(action, 'no_repair');
});

test('signals fail detect', () => {
  const cfg = __normaliseConfig({});
  const res = __signalsFromEvent({ type: 'step/end', data: { stepId: 's1', ok: false, verdict: 'FAIL' } }, cfg, {});
  assert.equal(res.repaieRequied, 'FAIL');
});

test('signals uncertain detect', () => {
  const cfg = __normaliseConfig({});
  const res = __signalsFromEvent({ type: 'step/end', data: { stepId: 's2', ok: true, verdict: 'uncertain' } }, cfg, {});
  assert.equal(res.repaieRequied, 'UNCERTAIN');
});

const INSPECT_TOOL = 'agentcoop_local_repair_inspect';

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx required');
  const service = ctx.reflect.get('agentcoop-local-repair');
  assert.ok(service, 'plugin service should be provided');
  const uniq = globalThis.crypto.randomUUID();
  const failSession = `repair-check-fail-${uniq}`;
  const okSession = `repair-check-ok-${uniq}`;
  try {
    const graph = {
      nodes: [{ id: `node-${uniq}`, role: 'researcher' }, { id: `node2-${uniq}`, role: 'writer' }],
      edges: [{ id: `edge-${uniq}`, from: `node-${uniq}`, to: `node2-${uniq}` }],
    };
    service.observeStep(failSession, { type: 'step/start', data: { stepId: `step-${uniq}`, graph } });
    const repaired = service.observeStep(failSession, { type: 'step/end', data: { stepId: `step-${uniq}`, nodeId: `node-${uniq}`, ok: false, verdict: 'FAIL' } });
    assert.equal(repaired.repaired, true);
    const stateFail = service.getState(failSession);
    assert.equal(stateFail.repairRounds, 1);
    assert.equal(stateFail.graph.nodes.find(n => n.id === `node-${uniq}`).retries, 1);
    assert.equal(stateFail.utilRepairbudget, service.config.repairBudget - 1);

    service.observeStep(okSession, { type: 'step/start', data: { stepId: `step-ok-${uniq}`, graph } });
    const noRepair = service.observeStep(okSession, { type: 'step/end', data: { stepId: `step-ok-${uniq}`, ok: true, verdict: 'PASS' } });
    assert.equal(noRepair.repaired, false);
    const stateOk = service.getState(okSession);
    assert.equal(stateOk.repairRounds, 0);
    assert.equal(stateOk.utilRepairbudget, service.config.repairBudget);
    assert.equal(stateOk.graph.nodes.find(n => n.id === `node-${uniq}`).retries, undefined);

    const callId = `repair-tool-${uniq}`;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: INSPECT_TOOL, arguments: JSON.stringify({ sessionId: failSession }) }],
      signal: new AbortController().signal,
    });
    const hit = batch.results.find(r => r.callId === callId);
    assert.ok(hit, 'diagnostic tool result present');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.exists, true);
    assert.equal(item.value.sessionId, failSession);
    assert.equal(item.value.repairRounds, 1);
    return true;
  } finally {
    service.clearSession(failSession);
    service.clearSession(okSession);
  }
}
