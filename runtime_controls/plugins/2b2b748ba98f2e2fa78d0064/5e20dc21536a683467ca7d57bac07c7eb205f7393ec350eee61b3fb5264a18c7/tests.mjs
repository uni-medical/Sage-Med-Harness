// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  apply,
  classifyTurn,
  buildRetrievalQueries,
  coarseRetrieve,
  draftPlans,
  mergeDrafts,
  runMxAgent,
  runDialogueChain,
  orchestrateRound,
  __internals,
} from './index.mjs';

const SERVICE = 'amieMxOrchestrator';

const DOCS = [
  {
    id: 'ng136',
    title: 'Hypertension in adults: diagnosis and management',
    abstract: 'Offer an ACE inhibitor or ARB to adults with hypertension and start treatment when clinic blood pressure is persistently high.',
    body: 'Titrate the dose of the ACE inhibitor to the maximum tolerated dose and review renal function.',
  },
  {
    id: 'bmj572',
    title: 'Metformin for type 2 diabetes',
    abstract: 'Start metformin for adults with type 2 diabetes when lifestyle measures alone do not control blood glucose.',
    body: 'Review the dose of metformin if renal function declines.',
  },
  {
    id: 'ng28',
    title: 'Asthma: inhaler technique',
    abstract: 'Assess inhaler technique before stepping up asthma therapy in adults.',
    body: 'Recommend a spacer for metered dose inhalers.',
  },
  {
    id: 'unrelated',
    title: 'Zebra husbandry',
    abstract: 'care of captive zebras',
    body: 'feeding schedules',
  },
];

function baseState(overrides = {}) {
  return {
    sessionId: 'session-1',
    visitNumber: 1,
    patientSummary: '',
    differentialDiagnosis: [],
    activeProblems: [],
    currentManagementPlan: [],
    planVersion: 0,
    rounds: 0,
    ...overrides,
  };
}

function createStubContext() {
  const services = new Map();
  const listeners = new Map();
  const effects = [];
  const ctx = {
    reflect: { get: (key) => services.get(key) },
    provide(key, value) {
      if (services.has(key)) {
        throw new Error(`service "${key}" has been registered`);
      }
      services.set(key, value);
      return () => services.delete(key);
    },
    on(event, handler) {
      listeners.set(event, handler);
      return () => listeners.delete(event);
    },
    effect(fn) {
      effects.push(fn());
    },
  };
  return { ctx, services, listeners, effects };
}

let messageCounter = 0;

function userMessage(text) {
  messageCounter += 1;
  return {
    id: `test-user-${messageCounter}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  };
}

function noticeMessage(text) {
  messageCounter += 1;
  return {
    id: `test-notice-${messageCounter}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'plan-mode', form: 'notice', summary: 'plan mode notice' },
  };
}

function stepPayload(sessionId, turn, step = 1) {
  return { agent: { id: sessionId }, turn, step, messages: [], signal: new AbortController().signal };
}

async function driveStep(handler, payload, messages) {
  return await handler(payload, async () => ({ kind: 'enter', messages }));
}

function textOf(message) {
  return message.content.map((block) => block.text).join('\n');
}

test('module exports the paper mechanism surface', () => {
  assert.equal(__internals.SERVICE, SERVICE);
  assert.deepEqual(__internals.DIALOGUE_STEPS, ['plan-response', 'generate-response', 'refine-response']);
  for (const fn of [apply, classifyTurn, buildRetrievalQueries, coarseRetrieve, draftPlans, mergeDrafts, runMxAgent, runDialogueChain, orchestrateRound]) {
    assert.equal(typeof fn, 'function');
  }
  assert.equal(typeof __internals.createOrchestrator, 'function');
});

test('apply provides the prefixed orchestration service', () => {
  const provided = new Map();
  const service = apply({ provide: (key, value) => provided.set(key, value) }, undefined);
  assert.equal(provided.get(SERVICE), service);
  assert.equal(typeof service.runRound, 'function');
});

test('apply is idempotent when the profile already installed the service', () => {
  const { ctx, services, listeners, effects } = createStubContext();
  const first = apply(ctx, undefined);
  assert.equal(services.get(SERVICE), first);
  assert.equal(effects.length, 1);

  let reapplyError = null;
  let second;
  try {
    second = apply(ctx, undefined);
  } catch (error) {
    reapplyError = error;
  }
  assert.equal(reapplyError, null);
  assert.equal(second, first);
  assert.equal(services.get(SERVICE), first);
  assert.equal(effects.length, 1, 'a re-apply must not register a second lifecycle effect');
  assert.equal(listeners.has('agent/pre-step'), true);
});

test('apply reuses a service that another fiber already provided', () => {
  const { ctx, services, listeners } = createStubContext();
  const existing = { runRound() {}, getState() {} };
  services.set(SERVICE, existing);
  assert.equal(apply(ctx, undefined), existing);
  assert.equal(listeners.size, 0);
});

test('apply rejects a missing ctx', () => {
  assert.throws(() => apply(undefined), TypeError);
  assert.throws(() => apply(null), TypeError);
  assert.throws(() => apply({}), TypeError);
});

test('config caps are normalized and clamped', () => {
  const cfg = __internals.normalizeConfig(undefined);
  assert.equal(cfg.maxRetrievalQueries, 5);
  assert.equal(cfg.maxDraftPlans, 4);
  assert.equal(cfg.maxGuidelineDocs, 6);
  assert.equal(cfg.maxDialogueSteps, 3);

  const clamped = __internals.normalizeConfig({ maxDialogueSteps: 99 });
  assert.equal(clamped.maxDialogueSteps, 3);

  assert.throws(() => __internals.normalizeConfig({ maxDraftPlans: 0 }), TypeError);
  assert.throws(() => __internals.normalizeConfig({ minQueryTokenLength: -1 }), TypeError);
  assert.throws(() => __internals.normalizeConfig({ managementTriggerKeywords: 'start' }), TypeError);
  assert.throws(() => __internals.normalizeConfig('nope'), TypeError);
});

test('classifyTurn separates management from social turns', () => {
  const management = classifyTurn({ text: 'Should I start an ACE inhibitor?' }, undefined);
  assert.equal(management.needsManagement, true);
  assert.deepEqual(management.matchedKeywords, ['start', 'should i']);
  assert.deepEqual(management.reasons, ['keyword:start']);

  const social = classifyTurn({ text: 'Thanks, that was helpful.' }, undefined);
  assert.equal(social.needsManagement, false);
  assert.deepEqual(social.matchedKeywords, []);

  const followUp = classifyTurn({ text: 'Hello again.', visitNumber: 2 }, undefined);
  assert.equal(followUp.needsManagement, false);
  assert.equal(followUp.isFollowUp, true);
  assert.deepEqual(followUp.reasons, ['follow-up-visit']);

  const withResults = classifyTurn({ text: 'Here are the results.', newResults: ['HbA1c 8.1%'] }, undefined);
  assert.equal(withResults.needsManagement, true);
  assert.deepEqual(withResults.reasons, ['new-results']);

  assert.throws(() => classifyTurn('nope', undefined), TypeError);
});

test('buildRetrievalQueries derives bounded queries from shared state', () => {
  const state = baseState({
    patientSummary: 'Adults with hypertension and type 2 diabetes',
    differentialDiagnosis: [{ condition: 'asthma' }],
    activeProblems: ['poorly controlled blood glucose'],
  });
  const queries = buildRetrievalQueries(state, { text: 'Should I start an ACE inhibitor?' }, undefined);
  assert.ok(queries.length >= 1);
  assert.ok(queries.length <= 5);
  assert.ok(queries[0].includes('start'));
  for (const query of queries) {
    assert.equal(typeof query, 'string');
    assert.equal(query, query.toLowerCase());
  }
  assert.equal(new Set(queries).size, queries.length);

  const capped = buildRetrievalQueries(state, { text: 'start ace inhibitor' }, { maxRetrievalQueries: 1 });
  assert.equal(capped.length, 1);

  assert.throws(() => buildRetrievalQueries(undefined, {}, undefined), TypeError);
  assert.throws(() => buildRetrievalQueries({}, 'nope', undefined), TypeError);
});

test('coarseRetrieve scores title over abstract over body and bounds results', () => {
  const hits = coarseRetrieve(DOCS, ['hypertension'], undefined);
  assert.equal(hits[0].id, 'ng136');
  assert.equal(hits[0].score, 3);
  assert.deepEqual(hits[0].matchedTokens, ['hypertension']);

  const empty = coarseRetrieve(DOCS, [], undefined);
  assert.deepEqual(empty, []);

  const none = coarseRetrieve(DOCS, ['qqqzzz'], undefined);
  assert.deepEqual(none, []);

  const bounded = coarseRetrieve(DOCS, ['start ace inhibitor metformin asthma'], { maxGuidelineDocs: 1 });
  assert.equal(bounded.length, 1);
  assert.equal(bounded[0].id, 'ng136');

  assert.throws(() => coarseRetrieve('nope', [], undefined), TypeError);
  assert.throws(() => coarseRetrieve([], 'nope', undefined), TypeError);
});

test('draftPlans rotates seeds so drafts differ, and bounds item count', () => {
  const retrieved = coarseRetrieve(DOCS, ['start ace inhibitor metformin asthma inhaler'], undefined);
  assert.ok(retrieved.length >= 3);
  const drafts = draftPlans(retrieved, baseState(), undefined);
  assert.equal(drafts.length, Math.min(4, retrieved.length));
  assert.notDeepEqual(drafts[0].items.map((i) => i.citations[0]), drafts[1].items.map((i) => i.citations[0]));
  for (const draft of drafts) {
    for (const item of draft.items) {
      assert.equal(typeof item.action, 'string');
      assert.equal(item.citations.length, 1);
      assert.ok(item.sourceScore > 0);
    }
  }

  assert.deepEqual(draftPlans([], baseState(), undefined), []);
  assert.throws(() => draftPlans(undefined, baseState(), undefined), TypeError);
  assert.throws(() => draftPlans([], undefined, undefined), TypeError);
});

test('mergeDrafts unions actions, caps citations, and orders by support score', () => {
  const merged = mergeDrafts(
    [
      { seed: 0, items: [{ action: 'b', citations: ['d1'], sourceScore: 2 }] },
      { seed: 1, items: [{ action: 'a', citations: ['d2'], sourceScore: 1 }, { action: 'b', citations: ['d3'], sourceScore: 5 }] },
    ],
    { maxCitationsPerItem: 1 },
  );
  assert.deepEqual(merged.map((item) => item.action), ['b', 'a']);
  assert.deepEqual(merged[0].citations, ['d1']);
  assert.equal(merged[0].support, 2);
  assert.equal(merged[0].totalScore, 7);

  assert.throws(() => mergeDrafts('nope', undefined), TypeError);
});

test('mergeDrafts tolerates malformed drafts', () => {
  assert.deepEqual(mergeDrafts([null, {}, { items: 'nope' }, { items: [null, { action: 7 }] }], undefined), []);
});

test('runMxAgent runs queries, retrieval, drafts and merged plan', () => {
  const state = baseState({ planVersion: 2 });
  const result = runMxAgent(state, { text: 'Should I start an ACE inhibitor for hypertension?' }, DOCS, undefined);
  assert.ok(result.queries.length > 0);
  assert.equal(result.retrieved[0].id, 'ng136');
  assert.ok(result.retrieved[0].score > 0);
  assert.equal(result.draftCount, Math.min(4, result.retrieved.length));
  assert.ok(result.plan.length > 0);
  assert.equal(result.plan[0].citations[0], 'ng136');
  assert.ok(result.plan[0].citations.length <= 3);
  assert.equal(result.planVersion, 3);
});

test('runMxAgent returns an empty plan when nothing is retrieved', () => {
  const result = runMxAgent(baseState(), { text: 'Please prescribe something unusual.' }, DOCS, undefined);
  assert.ok(result.queries.length > 0);
  assert.deepEqual(result.retrieved, []);
  assert.equal(result.draftCount, 0);
  assert.deepEqual(result.plan, []);
  assert.equal(result.planVersion, 1);
});

test('runDialogueChain walks the three reasoning steps in order', () => {
  const state = baseState({
    currentManagementPlan: [{ action: 'address-hypertension', citations: ['ng136'] }],
  });
  const chain = runDialogueChain({ text: 'Should I start an ACE inhibitor?' }, state, undefined);
  assert.deepEqual(chain.steps.map((step) => step.step), ['plan-response', 'generate-response', 'refine-response']);
  assert.deepEqual(chain.final.planItemsReferenced, ['address-hypertension']);
  assert.equal(chain.final.refined, true);

  const truncated = runDialogueChain({ text: 'Should I start an ACE inhibitor?' }, state, { maxDialogueSteps: 1 });
  assert.equal(truncated.steps.length, 1);
  assert.equal(truncated.final, null);

  assert.throws(() => runDialogueChain('nope', state, undefined), TypeError);
  assert.throws(() => runDialogueChain({}, 'nope', undefined), TypeError);
});

test('orchestrateRound skips the Mx agent on social turns', () => {
  const result = orchestrateRound(baseState(), { text: 'Thanks, see you next month.' }, DOCS, undefined);
  assert.equal(result.classification.needsManagement, false);
  assert.equal(result.mx, null);
  assert.equal(result.stopReason, 'dialogue-only');
  assert.equal(result.state.planVersion, 0);
  assert.deepEqual(result.state.currentManagementPlan, []);
  assert.equal(result.dialogue.steps.length, 3);
});

test('orchestrateRound writes a cited plan into shared state on management turns', () => {
  const result = orchestrateRound(baseState(), { text: 'Should I start an ACE inhibitor for hypertension?' }, DOCS, undefined);
  assert.equal(result.classification.needsManagement, true);
  assert.equal(result.stopReason, 'mx-plan-updated');
  assert.equal(result.state.planVersion, 1);
  assert.ok(result.state.currentManagementPlan.length > 0);
  for (const item of result.state.currentManagementPlan) {
    assert.ok(item.citations.includes('ng136'));
  }
  assert.deepEqual(result.dialogue.final.planItemsReferenced, result.state.currentManagementPlan.map((item) => item.action));
  assert.deepEqual(baseState().currentManagementPlan, [], 'the input state must not be mutated');
});

test('orchestrateRound rejects malformed inputs', () => {
  assert.throws(() => orchestrateRound(undefined, {}, [], undefined), TypeError);
  assert.throws(() => orchestrateRound({}, undefined, [], undefined), TypeError);
  assert.throws(() => orchestrateRound(baseState(), {}, 'not-documents', undefined), TypeError);
});

test('service keeps one lazily initialized state per session', () => {
  const { createOrchestrator } = __internals;
  const service = createOrchestrator(undefined);
  const state = service.getState('session-1');
  assert.equal(state.visitNumber, 1);
  assert.equal(state.planVersion, 0);
  assert.equal(state.rounds, 0);
  assert.equal(service.getState('session-1'), state);
  assert.notEqual(service.getState('session-2'), state);
  assert.throws(() => service.getState(''), TypeError);
  assert.throws(() => service.getState(undefined), TypeError);
});

test('service stores the shared clinical state', () => {
  const { createOrchestrator } = __internals;
  const service = createOrchestrator(undefined);
  service.setPatientSummary('session-1', '72 year old with hypertension');
  service.setDifferential('session-1', [{ condition: 'hypertension' }]);
  service.setActiveProblems('session-1', ['hypertension']);
  const state = service.getState('session-1');
  assert.equal(state.patientSummary, '72 year old with hypertension');
  assert.deepEqual(state.differentialDiagnosis, [{ condition: 'hypertension' }]);
  assert.deepEqual(state.activeProblems, ['hypertension']);
  assert.equal(service.advanceVisit('session-1'), 2);
  assert.equal(service.getState('session-1').visitNumber, 2);

  assert.throws(() => service.setDifferential('session-1', 'nope'), TypeError);
  assert.throws(() => service.setActiveProblems('session-1', 'nope'), TypeError);
});

test('service exposes the guideline corpus per session', () => {
  const { createOrchestrator } = __internals;
  const service = createOrchestrator(undefined);
  assert.deepEqual(service.getGuidelineDocuments('session-1'), []);
  const stored = service.setGuidelineDocuments('session-1', DOCS);
  assert.equal(stored.length, DOCS.length);
  const copy = service.getGuidelineDocuments('session-1');
  copy.push({ id: 'injected' });
  assert.equal(service.getGuidelineDocuments('session-1').length, DOCS.length);

  const result = service.runRound('session-1', { text: 'Should I start an ACE inhibitor for hypertension?' });
  assert.equal(result.mx.retrieved[0].id, 'ng136');

  assert.throws(() => service.setGuidelineDocuments('session-1', 'nope'), TypeError);
});

test('service.runRound records an auditable trace entry', () => {
  const { createOrchestrator } = __internals;
  const service = createOrchestrator(undefined);
  service.setGuidelineDocuments('session-1', DOCS);
  service.runRound('session-1', { text: 'Should I start an ACE inhibitor for hypertension?' });
  service.runRound('session-1', { text: 'Thanks, goodbye.' });

  const trace = service.getTrace();
  assert.equal(trace.length, 2);
  const round = trace[0];
  assert.equal(round.kind, 'round');
  assert.equal(round.round, 1);
  assert.equal(round.needsManagement, true);
  assert.equal(round.stopReason, 'mx-plan-updated');
  assert.deepEqual(round.steps, ['plan-response', 'generate-response', 'refine-response']);
  assert.ok(round.draftCount > 0);
  assert.ok(round.queries.length > 0);
  assert.ok(round.retrievedIds.includes('ng136'));
  assert.ok(round.planItemCount > 0);
  assert.equal(round.dialogueFinal.refined, true);

  const social = trace[1];
  assert.equal(social.needsManagement, false);
  assert.equal(social.stopReason, 'dialogue-only');
  assert.deepEqual(social.retrievedIds, []);
  assert.equal(social.draftCount, 0);

  service.clearTrace();
  assert.deepEqual(service.getTrace(), []);
});

test('service bounds the trace and the round budget', () => {
  const { createOrchestrator } = __internals;
  const service = createOrchestrator({ maxTraceEntries: 2, maxOrchestrationRounds: 2 });
  service.setGuidelineDocuments('session-1', DOCS);
  for (let i = 0; i < 4; i += 1) {
    service.runRound('session-1', { text: `follow up ${i}` });
  }
  assert.equal(service.getState('session-1').rounds, 2);
  const rejected = service.runRound('session-1', { text: 'follow up again' });
  assert.equal(rejected.rejected, true);
  assert.equal(rejected.reason, 'max-orchestration-rounds');
  assert.equal(service.getState('session-1').rounds, 2);
  const trace = service.getTrace();
  assert.ok(trace.length <= 2);
  assert.equal(trace[trace.length - 1].kind, 'round-rejected');
});

test('pre-step drives exactly one orchestration round per patient turn', async () => {
  const { ctx, listeners } = createStubContext();
  const service = apply(ctx, undefined);
  service.setGuidelineDocuments('session-1', DOCS);
  const handler = listeners.get('agent/pre-step');
  assert.equal(typeof handler, 'function');

  const payload = stepPayload('session-1', 1);
  const decision = await driveStep(handler, payload, [
    userMessage('Should I start an ACE inhibitor for this patient with hypertension?'),
  ]);
  assert.equal(decision.kind, 'enter');
  assert.equal(decision.messages.length, 2);
  const injected = decision.messages[1];
  assert.equal(injected.role, 'user');
  assert.equal(injected.content[0].type, 'text');
  assert.notEqual(injected.source.kind, 'user');
  assert.notEqual(injected.source.kind, 'runtime-context');
  assert.equal(injected.source.form, 'notice');
  assert.ok(injected.source.summary.length <= 120);
  const injectedText = textOf(injected);
  assert.ok(injectedText.includes('ng136'), 'the plan citation must be model-visible');
  assert.ok(injectedText.includes('plan-response'));
  assert.ok(injectedText.includes('v1'));

  const state = service.getState('session-1');
  assert.equal(state.rounds, 1);
  assert.equal(state.planVersion, 1);
  assert.ok(state.currentManagementPlan.length > 0);

  const replay = await driveStep(handler, payload, [userMessage('Should I start an ACE inhibitor for hypertension?')]);
  assert.equal(replay.messages.length, 1, 'the same turn must not be re-driven');
  assert.equal(service.getState('session-1').rounds, 1);

  const social = await driveStep(handler, stepPayload('session-1', 2), [userMessage('Thanks, see you next month.')]);
  assert.equal(social.messages.length, 1, 'a social turn must not inject a plan');
  assert.equal(service.getState('session-1').rounds, 2);
  assert.equal(service.getState('session-1').planVersion, 1);
});

test('pre-step ignores messages this Entry did not drive from a patient', async () => {
  const { ctx, listeners } = createStubContext();
  const service = apply(ctx, undefined);
  service.setGuidelineDocuments('session-1', DOCS);
  const handler = listeners.get('agent/pre-step');

  const noticeOnly = await driveStep(handler, stepPayload('session-1', 1), [noticeMessage('please prescribe something')]);
  assert.equal(noticeOnly.messages.length, 1);
  assert.equal(service.getState('session-1').rounds, 0);

  const empty = await driveStep(handler, stepPayload('session-1', 2), []);
  assert.deepEqual(empty.messages, []);

  const noAgent = await handler({ turn: 3, step: 1 }, async () => ({ kind: 'enter', messages: [userMessage('Should I start an ACE inhibitor?')] }));
  assert.equal(noAgent.messages.length, 1);
  assert.equal(service.getState('session-1').rounds, 0);
});

test('pre-step passes through decisions that are not enter', async () => {
  const { ctx, listeners } = createStubContext();
  apply(ctx, undefined);
  const handler = listeners.get('agent/pre-step');
  const rejected = { kind: 'reject' };
  const out = await handler(stepPayload('session-1', 1), async () => rejected);
  assert.equal(out, rejected);
});

test('pre-step stops the turn when the round budget is exhausted', async () => {
  const { ctx, listeners } = createStubContext();
  const service = apply(ctx, { maxOrchestrationRounds: 1 });
  service.setGuidelineDocuments('session-1', DOCS);
  const handler = listeners.get('agent/pre-step');

  const first = await driveStep(handler, stepPayload('session-1', 1), [userMessage('Should I start an ACE inhibitor for hypertension?')]);
  assert.equal(first.kind, 'enter');
  const second = await driveStep(handler, stepPayload('session-1', 2), [userMessage('Should I stop the ACE inhibitor?')]);
  assert.equal(second.kind, 'reject');
  assert.equal(service.getState('session-1').rounds, 1);
});

test('pre-step surfaces a failed round instead of breaking the turn', async () => {
  const { ctx, listeners } = createStubContext();
  const service = apply(ctx, undefined);
  service.getState('session-1');
  const handler = listeners.get('agent/pre-step');
  const warnings = [];
  ctx.logger = { warn: (...args) => warnings.push(args) };
  const originalRunRound = service.runRound;
  service.runRound = () => {
    throw new Error('planner exploded');
  };
  try {
    const decision = await driveStep(handler, stepPayload('session-1', 1), [userMessage('Should I start an ACE inhibitor?')]);
    assert.equal(decision.messages.length, 1);
    assert.equal(warnings.length, 1);
  } finally {
    service.runRound = originalRunRound;
  }
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get(SERVICE);
  assert.ok(service !== undefined && service !== null, `the profile must expose the installed ${SERVICE} service`);
  assert.equal(typeof service.runRound, 'function');
  assert.equal(typeof service.setGuidelineDocuments, 'function');
  assert.equal(typeof service.getGuidelineDocuments, 'function');
  assert.equal(typeof ctx.agents.create, 'function', 'the native AgentFactory must stay intact');

  assert.equal(apply(ctx, undefined), service, 're-applying the Entry must reuse the installed service');
  assert.equal(ctx.reflect.get(SERVICE), service);

  const caps = service.config;
  assert.equal(caps.maxRetrievalQueries, 5);
  assert.equal(caps.maxDraftPlans, 4);
  assert.equal(caps.maxGuidelineDocs, 6);
  assert.equal(caps.maxDialogueSteps, 3);

  const sessionId = `runtime-check-${randomUUID()}`;
  const initial = service.getState(sessionId);
  assert.equal(initial.visitNumber, 1);
  assert.equal(initial.planVersion, 0);
  assert.equal(initial.rounds, 0);
  assert.deepEqual(initial.currentManagementPlan, []);
  assert.throws(() => service.getState(''), TypeError);

  service.setPatientSummary(sessionId, 'Adult with persistent hypertension');
  service.setDifferential(sessionId, [{ condition: 'hypertension' }]);
  service.setActiveProblems(sessionId, ['hypertension']);
  service.setGuidelineDocuments(sessionId, DOCS);
  assert.throws(() => service.setGuidelineDocuments(sessionId, 'not-a-corpus'), TypeError);

  const management = service.runRound(sessionId, {
    text: 'Should I start an ACE inhibitor for this patient with hypertension?',
  });
  assert.equal(management.rejected, false);
  assert.equal(management.classification.needsManagement, true);
  assert.equal(management.stopReason, 'mx-plan-updated');
  assert.equal(management.state.rounds, 1);
  assert.equal(management.state.planVersion, 1);
  assert.ok(management.state.currentManagementPlan.length > 0);
  for (const item of management.state.currentManagementPlan) {
    assert.ok(item.citations.length > 0, 'every management item must cite a retrieved guideline');
  }
  assert.ok(management.mx.retrieved.some((doc) => doc.id === 'ng136'));

  const round = service.getTrace().filter((entry) => entry.sessionId === sessionId).find((entry) => entry.kind === 'round');
  assert.ok(round !== undefined, 'the round must be recorded in the structured trace');
  for (const stepName of ['plan-response', 'generate-response', 'refine-response']) {
    assert.ok(round.steps.includes(stepName), `the trace must record the ${stepName} dialogue step`);
  }
  assert.ok(round.queries.length > 0);
  assert.ok(round.retrievedIds.includes('ng136'));
  assert.ok(round.draftCount > 0);
  assert.equal(round.stopReason, 'mx-plan-updated');

  const social = service.runRound(sessionId, { text: 'Thank you, that was helpful.' });
  assert.equal(social.classification.needsManagement, false);
  assert.equal(social.stopReason, 'dialogue-only');
  assert.equal(social.state.rounds, 2);
  assert.equal(social.state.planVersion, 1);
  assert.equal(social.dialogue.steps.length, 3);

  const emptyId = `${sessionId}-empty`;
  service.setGuidelineDocuments(emptyId, DOCS);
  const empty = service.runRound(emptyId, { text: 'Please prescribe something unusual.' });
  assert.equal(empty.classification.needsManagement, true);
  assert.deepEqual(empty.mx.retrieved, []);
  assert.equal(empty.mx.draftCount, 0);
  assert.deepEqual(empty.state.currentManagementPlan, []);
  assert.equal(empty.state.planVersion, 1);

  return { sessions: 2, rounds: 3 };
}