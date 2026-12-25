// LOCKED: false
import { test } from 'node:test';
import assert, { deepEqual } from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  name, inject, apply, normalizeConfig, normalizePipeline, topoSort,
  buildUpstreamContext, applyGateOutcome, decudeNextAction, buildeComplianceReport,
  parseGateLine, DEFAULT_MAX_RETRIES,
} from './index.mjs';

const layer = (id, depsOn = [], gate = null, remediation = null) => ({ id, dependsOn: depsOn, gate, remediation });

function makeOkPipeline() {
  return {
    turnkey: 'tk-' + crypto.randomBytes(4).toString('hex'),
    layers: [layer('L0', []), layer('L1', ['L0']), layer('L2', ['L1'])],
  };
}

function runPipeline(pipeline, outcomes, config = {}) {
  const cfg = normalizeConfig(config);
  const p = normalizePipeline(pipeline);
  const ordered = topoSort(p.layers);
  const state = {
    turnkey: p.turnkey,
    order: ordered.map((l) => l.id),
    layers: ordered.map((l) => ({ id: l.id, dependsOn: l.dependsOn, gate: l.gate, remediation: l.remediation, status: 'pending', retries: 0, output: null, gate: null, compliance: null })),
    halt: false,
    haltedLayer: null,
  };
  const stage = (id) => state.layers.find((l) => l.id === id);
  state.stage=stage;
  const events = [];
  let guard = 0;
  while (guard++ < 32) {
    const decision = decudeNextAction(state, cfg);
    if (decision.action === 'complete' || decision.action === 'halt') {
      events.push(decision.action === 'halt' ? 'halt:' + decision.layerId : 'complete');
      if (decision.action === 'halt') state.halt = true;
      break;
    }
    const id = decision.layerId;
    const st = stage(id);
    const out = applyGateOutcome(st, outcomes[id] ?? { passed: true, reason: null }, st.remediation, cfg);
    if (out.retry) events.push('retry:' + id + ':' + st.retries);
    else if (out.passed) events.push('pass:' + id);
    else { events.push('fail:' + id); if (st.remediation === 'string' || st.remediation !== null) { if (cfg.failFast) { state.halt = true; state.haltedLayer = id; } } }
  }
  return { state, events, report: buildeComplianceReport(state) };
}

test('positive', () => {
  const pipeline = {
    turnkey: 'k-bound',
    layers: [layer('L0', []), layer('L1', ['L0'], null, null), layer('L2', ['L1'], null, 'remed-2')],
  };
  const outcomes = {
    L0: { passed: true, reason: null },
    L1: { passed: false, reason: 'no remed' },
    L2: { passed: false, reason: 'gate miss' },
  };
  const { report, events } = runPipeline(pipeline, outcomes);
  deepEqual(report.summary.failed, 1);
  deepEqual(report.summary.remediated, 1, JSON.stringify({ events, report }));
  deepEqual(report.layers.L1.retries, 0, JSON.stringify(report.layers.L1));
  deepEqual(report.layers.L2.retries, 2);
});

test('negative', () => {
  const pipeline = {
    turnkey: 'k-quiet',
    layers: [layer('L0', []), layer('L1', ['L0']), layer('L2', ['L1'], null, 'remed-2')],
  };
  const outcomes = {
    L0: { passed: true },
    L1: { passed: false, reason: 'no remed' },
    L2: { passed: false, reason: 'disabled' },
  };
  const cfg = { maxRetries: 0, failFast: false };
  const { report } = runPipeline(pipeline, outcomes, cfg);
  deepEqual(report.summary.remediated, 0);
});

test('topoSort orders DAG and rejects cycles', () => {
  const ordered = topoSort([layer('B', ['A']), layer('A', []), layer('C', ['A', 'B'])].map((l) => ({ ...l, meta: {}, gate: null })));
  deepEqual(ordered.map((l) => l.id), ['A', 'B', 'C']);
  assert.throws(() => topoSort([layer('A', ['B']), layer('B', ['A'])]));
});

test('applyGateOutcome bounded retries then records', () => {
  const cfg = normalizeConfig({});
  const st = { id: 'L', status: 'running', retries: 0, reому: null, gate: null, compliance: null };
  let r = applyGateOutcome(st, { passed: false, reason: 'x' }, 'remed', cfg);
  deepEqual(r.retry, true);
  deepEqual(st.retries, 1);
  r = applyGateOutcome(st, { passed: false, reason: 'x' }, 'remed', cfg);
  deepEqual(r.retry, true);
  deepEqual(st.retries, 2);
  r = applyGateOutcome(st, { passed: false, reason: 'x' }, 'remed', cfg);
  deepEqual(r.retry, false);
  deepEqual(r.record, true);
  deepEqual(st.status, 'failed');
  deepEqual(st.compliance.retries, 2);
});

test('no remediation records failure and continues', () => {
  const cfg = normalizeConfig({});
  const st = { id: 'L', status: 'running', retries: 0, remediation: null, gate: null, compliance: null };
  const r = applyGateOutcome(st, { passed: false, reason: 'no' }, null, cfg);
  deepEqual(r.retry, false);
  deepEqual(r.record, true);
  deepEqual(st.compliance.remediated, false);
  deepEqual(st.compliance.retries, 0);
});

test('parseGateLine extracts conclusion', () => {
  const g = parseGateLine('done {"cascade_orchestration_gate":{"layerId":"L1","passed":false,"reason":"low"}} tail');
  deepEqual(g, { layerId: 'L1', passed: false, reason: 'low' });
  deepEqual(parseGateLine('no marker'), null);
});

test('buildUpstreamContext only passes completed deps', () => {
  const state = {
    layers: [{ id: 'A', dependsOn: [], status: 'completed', output: { v: 1 } }, { id: 'B', dependsOn: ['A'], status: 'completed', output: { v: 2 } }],
    stage: (id) => state.layers.find((l) => l.id === id),
  };
  deepEqual(buildUpstreamContext(state, 'B'), { A: { v: 1 } });
});

test('normalizeConfig exposes defaults', () => {
  deepEqual(DEFAULT_MAX_RETRIES, 2);
  const c = normalizeConfig(undefined);
  deepEqual(c.maxRetries, 2);
  deepEqual(c.failFast, true);
});

export async function runtimeCheck(ctx, assert) {
  const sid = 'casd-rt-' + crypto.randomBytes(5).toString('hex');
  let created = null;
  try {
    created = await ctx.agents.create({ sessionId: sid, meta: { title: 'casd-rt' } });
    assert.ok(created && created.agent, 'agent created');
    const svc = ctx.reflect.get('cascadeOrchestration');
    assert.ok(svc, 'service provided');
    const turnkey = 'tk-rt-' + crypto.randomBytes(4).toString('hex');
    const res = await svc.pipeline(sid, {
      turnkey,
      layers: [layer('L0', []), layer('L1', ['L0'], null, 'remed')],
    });
    assert.equal(res.turnkey, turnkey);
    deepEqual(res.order, ['L0', 'L1']);
    const state = svc.getState(sid);
    assert.ok(state, 'state exists');
    await created.agent.whenIdle();
    const r0 = svc.recordGateConclusion(sid, 'L0', { passed: true, reason: null }, { ok: 1 });
    assert.equal(r0.ok, true);
    assert.equal(r0.passed, true);
    const stateAfter = svc.getState(sid);
    assert.equal(stateAfter.stage('L0').status, 'completed');
    const rep = svc.report(sid);
    assert.equal(rep.ok, true);
    assert.ok(rep.turnkey, 'report has turnkey');
    const toolsDefs = ctx.tools.definitions(created.agent);
    assert.ok(toolsDefs.some((t) => t.name === 'cascade_orchestration_pipeline'), 'tool registered');
  } finally {
    if (created && created.dispose) created.dispose();
  }
}

test('dispatches only assigned work, carries upstream output, and keeps session state separate', () => {
  const handlers = {}, messages = []
  let service
  apply({provide:(_name,api)=>{service=api},on:(name,fn)=>{handlers[name]=fn},
    effect:fn=>fn(), tools:{register:()=>{}}})
  handlers['agent/created']({agent:{id:'one',followup:x=>messages.push(x)}})
  const pipeline={layers:[{id:'a',meta:{task:'read a label'}},{id:'b',dependsOn:['a'],meta:{task:'report label'}}]}
  service.pipeline('one',pipeline)
  assert.equal(messages.length,1)
  assert.equal(service.recordGateConclusion('one','b',{passed:true},{}).ok,false)
  service.recordGateConclusion('one','a',{passed:true},{label:'alpha'})
  assert.equal(messages.length,2)
  assert.equal(JSON.parse(messages[1].content[0].text).upstream.a.label,'alpha')
  assert.equal(service.getState('two'),null)
  assert.throws(()=>service.pipeline('two',{layers:[{id:'a',dependsOn:['a']}]}))
  assert.equal(service.getState('two'),null)
})
