// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import * as plugin from './index.mjs';
import {
  ACTION_KINDS,
  WORKER_IDS,
  apply,
  applyReportToState,
  createState,
  describeOptimizationTargets,
  listWorkerProfiles,
  makeAction,
  normalizeConfig,
  planNextAction,
  planPure,
  recordActionToState,
  remainingActions,
  selectOptimizationTargets,
  workerProfile,
} from './index.mjs';

function expectThrow(fn, pattern) {
  assert.throws(fn, pattern);
}

function fakeAgent(id) {
  const sections = new Map();
  const effects = [];
  const systemPrompt = {
    section(options) {
      if (!options || typeof options.name !== 'string' || options.name === '') {
        throw new Error('section needs a name');
      }
      if (sections.has(options.name)) throw new Error('duplicate section ' + options.name);
      if (typeof options.text !== 'function') throw new Error('section needs a text provider');
      sections.set(options.name, options);
      return () => sections.delete(options.name);
    },
  };
  const agent = {
    id,
    session: {id, append() {}},
    ctx: {
      systemPrompt,
      effect(fn) {
        const dispose = fn();
        effects.push(dispose);
        let done = false;
        return () => {
          if (done) return;
          done = true;
          if (typeof dispose === 'function') dispose();
        };
      },
    },
  };
  return {
    agent,
    sections,
    dispose() {
      for (const dispose of effects) dispose();
      sections.clear();
    },
  };
}

function fakePluginContext() {
  const sections = new Map();
  const provided = new Map();
  const effects = [];
  const ctx = {
    systemPrompt: {
      section(options) {
        sections.set(options.name, options);
        return () => sections.delete(options.name);
      },
    },
    provide(name, value) {
      provided.set(name, value);
      return () => provided.delete(name);
    },
    effect(fn) {
      const dispose = fn();
      effects.push(dispose);
      return () => {
        if (typeof dispose === 'function') dispose();
      };
    },
  };
  return {
    ctx,
    sections,
    provided,
    dispose() {
      for (const dispose of effects) dispose();
    },
  };
}

test('plugin module has service-style metadata and inject list', () => {
  assert.equal(plugin.name, 'maddie-orchestrator');
  assert.deepEqual(plugin.inject, ['agents', 'systemPrompt']);
  assert.equal(plugin.default, undefined);
  assert.equal(typeof plugin.apply, 'function');
  assert.equal(plugin.setFactory, undefined);
});

test('worker profiles are the four MADDIE workers with paper roles', () => {
  assert.deepEqual(listWorkerProfiles().map((p) => p.id), WORKER_IDS);
  assert.equal(workerProfile('HitIdentifier').requiresArtifacts, false);
  assert.equal(workerProfile('Synthesizer').requiresArtifacts, true);
  assert.equal(workerProfile('LeadOptimizer').requiresArtifacts, true);
  assert.ok(workerProfile('LeadOptimizer').optimizes.includes('hERG'));
  assert.ok(workerProfile('LeadOptimizer').optimizes.includes('QED'));
  assert.ok(workerProfile('Evaluator').measures.includes('Vina'));
  expectThrow(() => workerProfile('nope'), /unknown worker/);
});

test('configuration defaults and paper limits', () => {
  assert.deepEqual(normalizeConfig(), {
    actionBudget: 100,
    reserveActions: 8,
    targetCount: 100,
    maxLeadForward: 40,
    maxOptimizeProperties: 3,
  });
  const state = createState();
  assert.equal(remainingActions(state), 100);
  assert.equal(state.p.size + state.s.size, 0);
  expectThrow(() => normalizeConfig({actionBudget: 5, reserveActions: 5}), /reserveActions/);
  expectThrow(() => normalizeConfig({actionBudget: 0}), /actionBudget/);
  expectThrow(() => normalizeConfig({actionBudget: 5, reserveActions: -1}), /reserveActions/);
  expectThrow(() => normalizeConfig({targetCount: 1.5}), /targetCount/);
  expectThrow(() => normalizeConfig({maxLeadForward: 0}), /maxLeadForward/);
  expectThrow(() => normalizeConfig({maxOptimizeProperties: 4}), /at most three/);
  assert.equal(normalizeConfig({actionBudget: 1, reserveActions: 0}).reserveActions, 0);
});

test('planner starts with HitIdentifier and then processes that worker', () => {
  assert.deepEqual(ACTION_KINDS, ['delegate', 'process']);
  const state = createState({actionBudget: 10, reserveActions: 2, targetCount: 9});
  const first = planPure(state);
  assert.equal(first.kind, 'delegate');
  assert.equal(first.worker, 'HitIdentifier');
  assert.ok(first.task.length > 0);
  recordActionToState(state, first);
  assert.equal(remainingActions(state), 9);
  const second = planPure(state);
  assert.equal(second.kind, 'process');
  assert.equal(second.worker, 'HitIdentifier');
  assert.ok(second.artifactRefs.length > 0);
});

test('invalid actions do not consume budget', () => {
  const state = createState({actionBudget: 10, reserveActions: 2, targetCount: 9});
  recordActionToState(state, planPure(state));
  expectThrow(
    () => recordActionToState(state, {kind: 'process', worker: 'Evaluator', artifactRefs: ['candidate:x']}),
    /most recently invoked/,
  );
  expectThrow(
    () => recordActionToState(state, {kind: 'delegate', worker: 'Synthesizer', task: 'verify'}),
    /requires artifactRefs/,
  );
  expectThrow(() => makeAction('process', 'HitIdentifier', {}), /at least one/);
  assert.equal(remainingActions(state), 9);
});

test('reports maintain P and S, and a failed property removes both', () => {
  const state = createState({actionBudget: 20, reserveActions: 3, targetCount: 10});
  applyReportToState(state, {
    worker: 'HitIdentifier',
    candidates: [
      {id: 'a', satisfiesProperties: true},
      {id: 'b', satisfiesProperties: true},
      {id: 'c', satisfiesProperties: false},
    ],
  });
  assert.deepEqual([...state.p].sort(), ['a', 'b']);
  assert.deepEqual([...state.s], []);
  applyReportToState(state, {
    worker: 'Synthesizer',
    routes: [
      {id: 'a', synthesizable: true},
      {id: 'b', synthesizable: false},
      {id: 'c', synthesizable: true},
    ],
  });
  assert.deepEqual([...state.s], ['a']);
  applyReportToState(state, {
    worker: 'Evaluator',
    candidates: [{id: 'a', satisfiesProperties: false}],
  });
  assert.deepEqual([...state.p], ['b']);
  assert.deepEqual([...state.s], []);
});

test('campaign stops at the target and rejects further actions', () => {
  const state = createState({actionBudget: 20, reserveActions: 2, targetCount: 1});
  applyReportToState(state, {
    worker: 'HitIdentifier',
    candidates: [{id: 'x', satisfiesProperties: true}],
  });
  applyReportToState(state, {
    worker: 'Synthesizer',
    routes: [{id: 'x', synthesizable: true}],
  });
  assert.equal(planNextAction(state), null);
  expectThrow(
    () => recordActionToState(state, {kind: 'delegate', worker: 'HitIdentifier', task: 'more'}),
    /already stopped/,
  );
});

test('budget exhaustion stops the campaign', () => {
  const state = createState({actionBudget: 2, reserveActions: 1, targetCount: 9});
  recordActionToState(state, planNextAction(state));
  recordActionToState(state, planNextAction(state));
  assert.equal(remainingActions(state), 0);
  assert.equal(planNextAction(state), null);
  expectThrow(
    () => recordActionToState(state, {kind: 'delegate', worker: 'HitIdentifier', task: 'more'}),
    /already stopped/,
  );
});

test('reserve phase bulk-forwards P to Synthesizer within maxLeadForward', () => {
  const state = createState({actionBudget: 10, reserveActions: 3, targetCount: 50, maxLeadForward: 2});
  applyReportToState(state, {
    worker: 'HitIdentifier',
    candidates: Array.from({length: 5}, (_, index) => ({id: 'p' + index, satisfiesProperties: true})),
  });
  for (let index = 0; index < 8; index += 1) {
    recordActionToState(state, planNextAction(state));
  }
  assert.equal(remainingActions(state), 2);
  const forwarded = planNextAction(state);
  assert.equal(forwarded.kind, 'delegate');
  assert.equal(forwarded.worker, 'Synthesizer');
  assert.equal(forwarded.artifactRefs.length, 2);
  assert.ok(forwarded.artifactRefs.every((ref) => ref.startsWith('candidate:')));
});

test('optimization targets are ranked, capped and described', () => {
  assert.deepEqual(
    selectOptimizationTargets({hERG: 5, QED: 3, DILI: 1, notOptimizable: 99, ClinTox: 0}),
    ['hERG', 'QED', 'DILI'],
  );
  assert.deepEqual(selectOptimizationTargets({hERG: 5, QED: 3}, 1), ['hERG']);
  expectThrow(() => selectOptimizationTargets({hERG: 1}, 4), /at most three/);
  expectThrow(() => selectOptimizationTargets({hERG: -1}), /non-negative/);
  expectThrow(() => selectOptimizationTargets({hERG: 1.5}), /non-negative/);
  expectThrow(() => describeOptimizationTargets(['unknown']), /no direction/);
  assert.deepEqual(
    describeOptimizationTargets(['hERG', 'QED', 'LogP', 'SAScore']),
    ['decrease hERG', 'increase QED', 'increase LogP', 'decrease SAScore'],
  );
});

test('service creates campaigns, plans, records and reports through one facade', () => {
  const plugin = fakePluginContext();
  const service = apply(plugin.ctx);
  assert.equal(plugin.provided.get('maddieOrchestrator'), service);
  assert.equal(service.profiles().length, 4);

  const campaign = service.createCampaign({actionBudget: 6, reserveActions: 2, targetCount: 1});
  let snap = service.inspect(campaign);
  assert.equal(snap.remainingActions, 6);
  assert.equal(snap.stopped, false);
  const first = service.planNextAction(campaign);
  assert.equal(first.worker, 'HitIdentifier');
  service.recordAction(campaign, first);
  snap = service.inspect(campaign);
  assert.equal(snap.remainingActions, 5);
  assert.equal(snap.actionsUsed, 1);

  service.applyReport(campaign, {
    worker: 'HitIdentifier',
    candidates: [{id: 'a', satisfiesProperties: true}],
  });
  assert.deepEqual(snap.p, []);
  snap = service.inspect(campaign);
  assert.deepEqual(snap.p, ['a']);

  service.applyReport(campaign, {
    worker: 'Synthesizer',
    routes: [{id: 'a', synthesizable: true}],
  });
  snap = service.inspect(campaign);
  assert.equal(snap.targetReached, true);
  assert.equal(snap.stopped, true);
  assert.equal(snap.finishReason, 'target-reached');
  assert.equal(service.planNextAction(campaign), null);
  expectThrow(() => service.recordAction(campaign, first), /already stopped/);
  plugin.dispose();
});

test('service rejects states not created by it', () => {
  const service = apply(fakePluginContext().ctx);
  expectThrow(() => service.inspect(createState()), /unknown campaign/);
});

test('attach registers one live per-Agent section and cleans it on stop', () => {
  const plugin = fakePluginContext();
  const service = apply(plugin.ctx);
  const fake = fakeAgent('session-a');
  const campaign = service.createCampaign({actionBudget: 4, reserveActions: 1, targetCount: 2});
  service.attach(fake.agent, campaign);

  assert.ok(fake.sections.has('maddie-orchestrator'));
  const section = fake.sections.get('maddie-orchestrator');
  const first = service.planNextAction(campaign);
  service.recordAction(campaign, first);
  const text = section.text({});
  assert.match(text, /MADDIE-ORCHESTRATOR/);
  assert.match(text, /remaining actions:\s*3/);
  assert.match(text, /next action:\s*process\s+HitIdentifier/);

  // Global fallback sees the attached campaign without a scope, and unknown
  // Agent sessions contribute nothing.
  const global = plugin.sections.get('maddie-orchestrator');
  assert.match(global.text({}), /remaining actions:\s*3/);
  assert.match(global.text({agent: fake.agent}), /remaining actions:\s*3/);
  assert.equal(global.text({agent: fakeAgent('other').agent}), '');

  // Replacing the attachment disposes the old section before registering a new one.
  const second = service.createCampaign({actionBudget: 5, reserveActions: 1, targetCount: 2});
  service.attach(fake.agent, second);
  assert.equal(fake.sections.size, 1);
  assert.match(fake.sections.get('maddie-orchestrator').text({}), /remaining actions:\s*5/);

  // A stopped campaign disappears from the prompt.
  service.recordAction(second, service.planNextAction(second));
  const stopCampaign = service.createCampaign({actionBudget: 1, reserveActions: 0, targetCount: 9});
  service.attach(fakeAgent('session-b').agent, stopCampaign);
  service.recordAction(stopCampaign, service.planNextAction(stopCampaign));
  assert.equal(service.inspect(stopCampaign).stopped, true);
  plugin.dispose();
});

test('agent scope disposal removes the section and attachment', () => {
  const plugin = fakePluginContext();
  const service = apply(plugin.ctx);
  const fake = fakeAgent('session-c');
  const campaign = service.createCampaign();
  service.attach(fake.agent, campaign);
  assert.ok(fake.sections.has('maddie-orchestrator'));
  fake.dispose();
  assert.equal(fake.sections.size, 0);
  assert.equal(plugin.sections.get('maddie-orchestrator').text({}), '');
  assert.equal(service.detach(fake.agent), false);
  plugin.dispose();
});

test('attach validates the native Agent surface and refuses stopped campaigns', () => {
  const service = apply(fakePluginContext().ctx);
  const campaign = service.createCampaign();
  expectThrow(() => service.attach({}, campaign), /session id/);
  const fake = fakeAgent('session-d');
  delete fake.agent.ctx.systemPrompt;
  expectThrow(() => service.attach(fake.agent, campaign), /systemPrompt/);

  const stopped = service.createCampaign({actionBudget: 1, reserveActions: 0, targetCount: 9});
  service.recordAction(stopped, service.planNextAction(stopped));
  expectThrow(() => service.attach(fakeAgent('session-e').agent, stopped), /already stopped/);
});
// Install-time self-check: the generated Plugin is loaded into a real DSH
// Profile before tests run.  Keep this export independent of fake contexts so
// the host can prove that apply() registered the service and prompt section.
export async function runtimeCheck(ctx, check) {
  check.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires a real DSH context');
  check.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'ctx.systemPrompt must be available');
  let service = ctx.maddieOrchestrator;
  if (!service && typeof ctx.get === 'function') {
    try { service = ctx.get('maddieOrchestrator'); } catch {}
  }
  check.ok(service && typeof service.createCampaign === 'function', 'apply must provide the maddieOrchestrator service');
  check.equal(service.profiles().length, 4, 'the service must expose the four MADDIE worker profiles');

  check.ok(ctx.agents && typeof ctx.agents.create === 'function', 'ctx.agents.create must be available');
  const campaign = service.createCampaign({actionBudget: 4, reserveActions: 1, targetCount: 2});
  const created = await ctx.agents.create({
    sessionId: 'maddie-orchestrator-runtime-' + globalThis.crypto.randomUUID(),
    meta: {cwd: process.cwd()},
  });
  try {
    service.attach(created.agent, campaign);
    const first = service.planNextAction(campaign);
    check.equal(first.kind, 'delegate', 'an empty campaign must start with delegation');
    check.equal(first.worker, 'HitIdentifier', 'the first worker must be HitIdentifier');
    service.recordAction(campaign, first);
    check.equal(service.inspect(campaign).remainingActions, 3, 'recording one action must consume one budget unit');
    service.applyReport(campaign, {
      worker: 'HitIdentifier',
      candidates: [{id: 'runtime-1', satisfiesProperties: true}],
    });
    check.deepEqual(service.inspect(campaign).p, ['runtime-1'], 'a worker report must update P');

    const assembled = await created.agent.ctx.systemPrompt.assemble({scope: created.agent});
    const section = assembled.sections.find((candidate) => candidate.name === 'maddie-orchestrator');
    check.ok(section, 'the attached Agent must own the maddie-orchestrator prompt section');
    check.match(String(section.text), /MADDIE-ORCHESTRATOR/, 'the section must keep its stable marker');
    check.match(String(section.text), /remaining actions:\s*3/, 'the section must reflect the campaign budget');
  } finally {
    await created.dispose();
  }
}
