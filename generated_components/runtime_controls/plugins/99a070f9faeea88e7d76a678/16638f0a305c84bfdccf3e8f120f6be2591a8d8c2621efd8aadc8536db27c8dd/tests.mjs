// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createRoutingController,
  computeUseMulti,
  buildLearnedFeatures,
  deriveTrainingLabel,
  hasZeroPartialMatchOverlap,
  SERVICE_NAME,
  TOOL_NAME
} from './index.mjs';

function ids(prefix) {
  let n = 0;
  return () => prefix + '-' + (++n);
}

test('positive', async () => {
  let calls = 0;
  const control = createRoutingController({
    idFactory: ids('positive'),
    pipelineRunner: async (request) => {
      calls += 1;
      assert.deepEqual(request.stages, ['extraction', 'radiological_formulation', 'internal_medicine_formulation', 'synthesis']);
      return { labelSet: ['Cardiomegaly'], from: 'multi-agent-pipeline' };
    }
  });
  const cfg = control.configure({ enabled: true, strategy: 'heuristic_a' });
  assert.equal(cfg.ok, true, cfg.error);
  const single = { labelSet: ['Normal'] };
  const out = await control.processCompletion({
    sessionId: 'positive-session',
    completionId: 'positive-completion',
    routingState: { normality: 'Normal', severityLevel: 2 },
    singleOutput: single
  });
  assert.equal(out.ok, true, out.error);
  assert.equal(out.useMulti, true);
  assert.equal(out.escallated, true);
  assert.equal(out.returnedFrom, 'multi_agent_pipeline');
  assert.equal(out.singleOutputSuppressed, true);
  assert.equal(out.pipelineInvoked, true);
  assert.equal(calls, 1);
  assert.deepEqual(out.output, { labelSet: ['Cardiomegaly'], from: 'multi-agent-pipeline' });
});

test('negative', async () => {
  let calls = 0;
  const control = createRoutingController({
    idFactory: ids('negative'),
    pipelineRunner: async () => {
      calls += 1;
      return { labelSet: ['unexpected'] };
    }
  });
  assert.equal(control.configure({ enabled: true, strategy: 'heuristic_a' }).ok, true);
  const single = { labelSet: ['Normal'] };
  const out = await control.processCompletion({
    sessionId: 'negative-session',
    completionId: 'negative-completion',
    routingState: { normality: 'Normal', severityLevel: 1 },
    singleOutput: single
  });
  assert.equal(out.ok, true, out.error);
  assert.equal(out.useMulti, false);
  assert.equal(out.escallated, false);
  assert.equal(out.returnedFrom, 'single');
  assert.equal(out.pipelineInvoked, false);
  assert.equal(out.singleOutputSuppressed, false);
  assert.equal(calls, 0);
  assert.deepEqual(out.output, single);
});

test('switch-and-strategy-switch-alter-escalated-set', async () => {
  let calls = 0;
  const control = createRoutingController({
    idFactory: ids('switch'),
    pipelineRunner: async () => {
      calls += 1;
      return { labelSet: ['multi'] };
    }
  });
  assert.equal(control.configure({ enabled: true, strategy: 'always_single' }).ok, true);
  const s1 = await control.processCompletion({ sessionId: 'switch-s1', decisionId: 'd1', singleOutput: { labelSet: ['Normal'] } });
  assert.equal(s1.returnedFrom, 'single');
  assert.equal(calls, 0);
  const switchStrategy = control.configure({ strategy: 'always_multi' });
  assert.equal(switchStrategy.ok, true, switchStrategy.error);
  assert.equal(switchStrategy.enabled, true);
  assert.equal(switchStrategy.strategy, 'always_multi');
  const s2 = await control.processCompletion({ sessionId: 'switch-s2', decisionId: 'd2', routingState: { normality: 'Abnormal', severityLevel: 2 }, singleOutput: { labelSet: ['Normal'] } });
  assert.equal(s2.escallated, true);
  assert.equal(s2.returnedFrom, 'multi_agent_pipeline');
  assert.equal(calls, 1);
  const switchEnabled = control.configure({ enabled: false });
  assert.equal(switchEnabled.ok, true, switchEnabled.error);
  assert.equal(switchEnabled.strategy, 'always_multi');
  const s3 = await control.processCompletion({ sessionId: 'switch-s3', decisionId: 'd3', singleOutput: { labelSet: ['Normal'] } });
  assert.equal(s3.escallated, false);
  assert.equal(s3.returnedFrom, 'single');
  assert.equal(calls, 1);
  assert.equal(s3.reason, 'routing-disabled');
});

test('heuristic-b-offline-and-empty-overlap', async () => {
  let calls = 0;
  const control = createRoutingController({
    idFactory: ids('hb'),
    pipelineRunner: async () => {
      calls += 1;
      return { labelSet: ['multi'] };
    }
  });
  const onlineCfg = control.configure({ enabled: true, strategy: 'heuristic_b' });
  assert.equal(onlineCfg.ok, false);
  assert.equal(onlineCfg.missingConfig.includes('mode'), true);
  const offCfg = control.configure({ enabled: true, strategy: 'heuristic_b', mode: 'offline' });
  assert.equal(offCfg.ok, true, offCfg.error);
  const missing = await control.processCompletion({ sessionId: 'hb-missing', singleOutput: { labelSet: ['Normal'] } });
  assert.equal(missing.ok, false);
  assert.equal(missing.pipelineInvoked, false);
  assert.equal(missing.singleOutputSuppressed, true);
  assert.equal(calls, 0);
  const escalate = await control.processCompletion({
    sessionId: 'hb-pos',
    routingState: { predictedLabels: ['Normal'], groundTruthLabels: ['Cardiomegaly', 'Edema'] },
    singleOutput: { labelSet: ['Normal'] }
  });
  assert.equal(escalate.ok, true, escalate.error);
  assert.equal(escalate.useMulti, true);
  assert.equal(escalate.returnedFrom, 'multi_agent_pipeline');
  assert.equal(calls, 1);
  const direct = await control.processCompletion({
    sessionId: 'hb-neg',
    routingState: { predictedLabels: ['Edema'], groundTruthLabels: ['Cardiomegaly', 'Edema'] },
    singleOutput: { labelSet: ['Edema'] }
  });
  assert.equal(direct.ok, true, direct.error);
  assert.equal(direct.useMulti, false);
  assert.equal(direct.returnedFrom, 'single');
  assert.equal(calls, 1);
  const oracleCfg = control.configure({ strategy: 'hindsight_oracle' });
  assert.equal(oracleCfg.ok, true, oracleCfg.error);
  const oracle = await control.processCompletion({
    sessionId: 'hb-oracle',
    routingState: { singleMacroF1: 0.2, multiMacroF1: 0.3 },
    singleOutput: { labelSet: ['Normal'] }
  });
  assert.equal(oracle.ok, true, oracle.error);
  assert.equal(oracle.useMulti, true);
  assert.equal(calls, 2);
  assert.equal(hasZeroPartialMatchOverlap(['A'], ['A']), false);
  assert.equal(hasZeroPartialMatchOverlap(['A'], ['B']), true);
});

test('learned-router-uses-host-predictor-and-features', async () => {
  let calls = 0;
  let lastRequest = null;
  let seen = null;
  const control = createRoutingController({
    idFactory: ids('learned'),
    pipelineRunner: async (request) => {
      calls += 1;
      lastRequest = request;
      return { labelSet: ['Cardiomegaly'] };
    }
  });
  const missingPredictor = control.configure({ enabled: true, strategy: 'learned_logistic' });
  assert.equal(missingPredictor.ok, false);
  assert.equal(missingPredictor.missingConfig.includes('learnedPredictor'), true);
  control.setLearnedPredictor((features) => {
    seen = features;
    return features.predictedLabelCount > 1;
  });
  const okCfg = control.configure({ enabled: true, strategy: 'learned_logistic' });
  assert.equal(okCfg.ok, true, okCfg.error);
  const state = {
    normality: 'Abnormal',
    predictedLabelCount: 2,
    tokenCount: 12,
    severityLevel: 2,
    partialMatchFlags: [0, 1]
  };
  const pos = await control.processCompletion({ sessionId: 'learned-pos', routingState: state, singleOutput: { labelSet: ['Normal'] } });
  assert.equal(pos.ok, true, pos.error);
  assert.equal(pos.escallated, true);
  assert.equal(pos.returnedFrom, 'multi_agent_pipeline');
  assert.equal(calls, 1);
  assert.deepEqual(seen, {
    predictedLabelCount: 2,
    normalityFlag: false,
    tokenCount: 12,
    severityLevel: 2,
    partialMatchFlags: [0, 1]
  });
  assert.deepEqual(lastRequest.routingState, {
    normality: 'Abnormal',
    predictedLabelCount: 2,
    tokenCount: 12,
    severityLevel: 2
  });
  assert.deepEqual(buildLearnedFeatures(state), {
    predictedLabelCount: 2,
    normalityFlag: false,
    tokenCount: 12,
    severityLevel: 2,
    partialMatchFlags: [0, 1]
  });
  const negState = {
    normality: 'Abnormal',
    predictedLabelCount: 1,
    tokenCount: 12,
    severityLevel: 2,
    partialMatchFlags: [0, 1]
  };
  const neg = await control.processCompletion({ sessionId: 'learned-neg', routingState: negState, singleOutput: { labelSet: ['Normal'] } });
  assert.equal(neg.ok, true, neg.error);
  assert.equal(neg.useMulti, false);
  assert.equal(neg.returnedFrom, 'single');
  assert.equal(calls, 1);
  const invalidState = {
    normality: 'Abnormal',
    predictedLabelCount: 2,
    tokenCount: 12,
    severityLevel: 2
  };
  const invalid = await control.processCompletion({ sessionId: 'learned-invalid', routingState: invalidState, singleOutput: { labelSet: ['Normal'] } });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.singleOutputSuppressed, true);
  assert.equal(calls, 1);
  assert.equal(deriveTrainingLabel({ singleMacroF1: 0.2, multiMacroF1: 0.3 }), true);
  assert.equal(deriveTrainingLabel({ singleMacroF1: 0.3, multiMacroF1: 0.3 }), false);
  assert.throws(() => deriveTrainingLabel({ singleMacroF1: 0.2 }), /singleMacroF1 and multiMacroF1/);
});

test('missing-pipeline-fails-closed', async () => {
  const control = createRoutingController({
    idFactory: ids('fail'),
    pipelineRunner: async () => ({ labelSet: ['multi'] })
  });
  assert.equal(control.configure({ enabled: true, strategy: 'always_multi' }).ok, true);
  control.setPipelineRunner(null);
  const out = await control.processCompletion({
    sessionId: 'fail-session',
    routingState: { normality: 'Normal', severityLevel: 2 },
    singleOutput: { labelSet: ['Normal'] }
  });
  assert.equal(out.ok, false);
  assert.equal(out.useMulti, true);
  assert.equal(out.returnedFrom, null);
  assert.equal(out.singleOutputSuppressed, true);
  assert.equal(out.pipelineInvoked, false);
  assert.deepEqual(out.missingConfig, ['pipelineRunner']);
  const recfg = control.configure({ enabled: true, strategy: 'always_multi' });
  assert.equal(recfg.ok, false);
  assert.equal(recfg.missingConfig.includes('pipelineRunner'), true);
  const throwing = createRoutingController({
    idFactory: ids('failthrow'),
    pipelineRunner: async () => {
      throw new Error('pipeline-down');
    }
  });
  assert.equal(throwing.configure({ enabled: true, strategy: 'always_multi' }).ok, true);
  const thrownOut = await throwing.processCompletion({ sessionId: 'failthrow-session', singleOutput: { labelSet: ['Normal'] } });
  assert.equal(thrownOut.ok, false);
  assert.equal(thrownOut.pipelineInvoked, true);
  assert.equal(thrownOut.returnedFrom, null);
  assert.equal(thrownOut.singleOutputSuppressed, true);
  assert.equal(thrownOut.code, 'pipeline-failed');
});

test('compute-use-multi-boundaries', () => {
  assert.equal(computeUseMulti({ strategy: 'always_single', routingState: {} }), false);
  assert.equal(computeUseMulti({ strategy: 'always_multi' }), true);
  assert.equal(computeUseMulti({ strategy: 'heuristic_a', routingState: { normality: 'Normal', severityLevel: 2 } }), true);
  assert.equal(computeUseMulti({ strategy: 'heuristic_a', routingState: { normality: 'Abnormal', severityLevel: 2 } }), false);
  assert.equal(computeUseMulti({ strategy: 'heuristic_a', routingState: { normality: 'Normal', severityLevel: 1 } }), false);
  assert.throws(() => computeUseMulti({ strategy: 'bogus' }), /Unknown routing strategy/);
  assert.throws(() => computeUseMulti({ strategy: 'heuristic_a', routingState: { normality: 'Normal' } }), /severityLevel/);
  assert.throws(() => computeUseMulti({ strategy: 'heuristic_b', mode: 'online', routingState: { predictedLabels: ['Normal'], groundTruthLabels: ['Normal'] } }), /offline/);
});

test('session-state-isolation-and-cleanup', async () => {
  let calls = 0;
  const control = createRoutingController({
    idFactory: ids('iso'),
    pipelineRunner: async () => {
      calls += 1;
      return { labelSet: ['multi'] };
    }
  });
  assert.equal(control.configure({ enabled: true, strategy: 'always_multi' }).ok, true);
  const a = await control.processCompletion({ sessionId: 'session-a', decisionId: 'iso-a', singleOutput: { labelSet: ['Normal'] } });
  assert.equal(a.escallated, true);
  const status1 = control.status();
  assert.equal(status1.sessions['session-a'].escallated, 1);
  const removed = control.clearSession('session-a');
  assert.equal(removed.ok, true);
  assert.equal(removed.removed, true);
  const status2 = control.status();
  assert.equal(status2.sessions['session-a'], undefined);
  const b = await control.processCompletion({ sessionId: 'session-b', decisionId: 'iso-b', singleOutput: { labelSet: ['Normal'] } });
  assert.equal(b.escalated, true);
  assert.equal(calls, 2);
});

export async function runtimeCheck(ctx, assert) {
  let service = null;
  try {
    service = ctx.reflect.get(SERVICE_NAME);
  } catch (err) {}
  if (!service) {
    try {
      service = ctx[SERVICE_NAME];
    } catch (err) {}
  }
  assert.ok(service && typeof service.complete === 'function', 'med escalation routing service must be registered');
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  const toolDef = definitions.find((item) => item && item.name === TOOL_NAME);
  assert.ok(toolDef, 'medRouteControl tool must be registered');
  const base = globalThis.crypto.randomUUID();
  const posSession = 'runtime-pos-' + base;
  const negSession = 'runtime-neg-' + base;
  const heurSession = 'runtime-heur-' + base;
  let calls = 0;
  let lastRequest = null;
  try {
    service.setPipelineRunner(async (request) => {
      calls += 1;
      lastRequest = request;
      return { labelSet: ['synthetic-pipeline-label'], from: 'runtime-check-pipeline' };
    });
    const configured = service.configure({ enabled: true, strategy: 'always_multi' });
    assert.equal(configured.ok, true, configured.error);
    const positive = await service.complete({
      sessionId: posSession,
      decisionId: base + '-pos',
      routingState: { normality: 'Abnormal', predictedLabelCount: 2, tokenCount: 10, severityLevel: 2, partialMatchFlags: [0, 1] },
      singleOutput: { labelSet: ['Normal'] }
    });
    assert.equal(positive.ok, true, positive.error);
    assert.equal(positive.useMulti, true);
    assert.equal(positive.returnedFrom, 'multi_agent_pipeline');
    assert.equal(positive.singleOutputSuppressed, true);
    assert.equal(calls, 1);
    assert.equal(lastRequest.decisionId, base + '-pos');
    assert.deepEqual(lastRequest.stages, ['extraction', 'radiological_formulation', 'internal_medicine_formulation', 'synthesis']);
    assert.deepEqual(positive.output, { labelSet: ['synthetic-pipeline-label'], from: 'runtime-check-pipeline' });
    const offSwitch = service.configure({ enabled: false });
    assert.equal(offSwitch.ok, true, offSwitch.error);
    assert.equal(offSwitch.strategy, 'always_multi');
    const negative = await service.complete({ sessionId: negSession, decisionId: base + '-neg', singleOutput: { labelSet: ['Normal'] } });
    assert.equal(negative.ok, true, negative.error);
    assert.equal(negative.useMulti, false);
    assert.equal(negative.returnedFrom, 'single');
    assert.equal(negative.pipelineInvoked, false);
    assert.equal(negative.singleOutputSuppressed, false);
    assert.equal(calls, 1);
    assert.deepEqual(negative.output, { labelSet: ['Normal'] });
    const onHeuristic = service.configure({ enabled: true, strategy: 'heuristic_a' });
    assert.equal(onHeuristic.ok, true, onHeuristic.error);
    const heur = await service.complete({
      sessionId: heurSession,
      decisionId: base + '-heur',
      routingState: { normality: 'Normal', severityLevel: 2 },
      singleOutput: { labelSet: ['Normal'] }
    });
    assert.equal(heur.ok, true, heur.error);
    assert.equal(heur.escallated, true);
    assert.equal(heur.returnedFrom, 'multi_agent_pipeline');
    assert.equal(calls, 2);
  } finally {
    try { service.configure({ enabled: false, strategy: 'always_single', mode: 'online' }); } catch (err) {}
    try { service.setPipelineRunner(null); } catch (err) {}
    try { service.clearSession(posSession); } catch (err) {}
    try { service.clearSession(negSession); } catch (err) {}
    try { service.clearSession(heurSession); } catch (err) {}
  }
}