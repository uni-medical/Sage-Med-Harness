// LOCKED: false
/**
 * Independent acceptance: AMIE fast/slow dual-process orchestration Entry.
 *
 * Paper basis (Nature 2026, AMIE disease management, Methods): the dialogue
 * agent runs a per-turn chain of reasoning (plan -> generate -> refine) and
 * invokes the Mx agent when management reasoning is needed; the Mx agent
 * generates up to five retrieval queries, coarsely retrieves guideline
 * documents, drafts four plans, merges them into one plan whose items carry
 * citations, and writes the shared agent state the dialogue side reads.
 *
 * This file never imports the Entry source tree and never builds a fake ctx.
 * The runtime phase calls the installed prefixed service through ctx.reflect.
 * The integration phase drives real Agent turns through runTask and requires
 * the mechanism to decide scheduling and to feed the plan into the model call.
 */

const SERVICE_NAME = 'amieMxOrchestrator';
const STEP_NAMES = ['plan-response', 'generate-response', 'refine-response'];

const GUIDE_DOCS = [
  {
    id: 'ng136',
    title: 'Hypertension in adults',
    abstract: 'diagnosis and management of hypertension in primary care',
    body: 'start ace inhibitor; titrate dose for hypertension',
  },
  {
    id: 'bmj572',
    title: 'Type 2 diabetes mellitus',
    abstract: 'management of diabetes with metformin',
    body: 'titrate metformin dose for diabetes control',
  },
  {
    id: 'ng28',
    title: 'Asthma inhaler technique',
    abstract: 'asthma control and inhaler review',
    body: 'monitor asthma control with inhaler technique',
  },
  {
    id: 'unrelated',
    title: 'Zebra husbandry',
    abstract: 'care of captive zebras',
    body: 'feeding schedules for zebras',
  },
];

/** Model-visible text of one request: only messages[].content text blocks. */
function visibleText(request) {
  const parts = [];
  for (const message of request?.messages ?? []) {
    const content = message?.content;
    if (typeof content === 'string') {
      parts.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    }
  }
  return parts.join('\n');
}

function serviceOf(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'check needs the real DSH ctx');
  let service;
  try {
    service = ctx.reflect.get(SERVICE_NAME);
  } catch (error) {
    assert.fail('ctx.reflect.get(' + SERVICE_NAME + ') failed: ' + String(error));
  }
  assert.ok(service && typeof service === 'object',
    'the installed profile must expose the declared prefixed orchestration service ' + SERVICE_NAME);
  return service;
}

function capsOf(service) {
  const cfg = service.config && typeof service.config === 'object' ? service.config : {};
  const cap = (declared, actual) => (Number.isInteger(actual) && actual > 0 ? Math.min(declared, actual) : declared);
  return {
    cfg,
    queries: cap(5, cfg.maxRetrievalQueries),
    drafts: cap(4, cfg.maxDraftPlans),
    docs: cap(6, cfg.maxGuidelineDocs),
    items: cap(24, cfg.maxPlanItems),
    citations: cap(3, cfg.maxCitationsPerItem),
    rounds: Number.isInteger(cfg.maxOrchestrationRounds) && cfg.maxOrchestrationRounds > 0 ? cfg.maxOrchestrationRounds : 8,
    trace: Number.isInteger(cfg.maxTraceEntries) && cfg.maxTraceEntries > 0 ? cfg.maxTraceEntries : 200,
  };
}

function checkPlan(plan, retrievedIds, caps, assert, label) {
  assert.ok(Array.isArray(plan) && plan.length > 0 && plan.length <= caps.items,
    label + ': merged plan must have 1..' + caps.items + ' items, got ' + JSON.stringify(plan?.length));
  const cited = new Set();
  for (const item of plan) {
    assert.equal(typeof item.action, 'string', label + ': each plan item must name an action');
    assert.ok(Array.isArray(item.citations) && item.citations.length >= 1 && item.citations.length <= caps.citations,
      label + ': each item must carry 1..' + caps.citations + ' citations, got ' + JSON.stringify(item.citations));
    assert.equal(new Set(item.citations).size, item.citations.length, label + ': item citations must be deduplicated');
    for (const citation of item.citations) {
      assert.ok(retrievedIds.has(citation), label + ': citation ' + citation + ' must come from a retrieved guideline document');
      cited.add(citation);
    }
  }
  return cited;
}

/**
 * Runtime phase: the installed service must implement the paper's dual-process
 * control as observable, bounded, stateful behaviour (no model or network calls).
 */
export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'orchestration', 'this Entry declares the orchestration role');
  const service = serviceOf(ctx, assert);
  assert.equal(typeof ctx.agents?.create, 'function', 'native agent registry must stay available (extension, not replacement)');
  for (const method of ['getState', 'setPatientSummary', 'setDifferential', 'setActiveProblems', 'advanceVisit', 'runRound', 'getTrace']) {
    assert.equal(typeof service[method], 'function', 'service must implement ' + method + '()');
  }
  const caps = capsOf(service);
  assert.ok(Number.isInteger(caps.cfg.maxDialogueSteps) && caps.cfg.maxDialogueSteps >= 1 && caps.cfg.maxDialogueSteps <= STEP_NAMES.length,
    'the dialogue step budget must stay bounded by the three chain steps, got ' + JSON.stringify(caps.cfg.maxDialogueSteps));

  const next = (label) => 'check-' + label + '-' + Math.random().toString(36).slice(2, 10);
  const mx = next('mx');
  const mx2 = next('mx2');
  const asthma = next('asthma');
  const social = next('social');
  const results = next('results');
  const visit = next('visit');
  const budget = next('budget');
  const empty = next('empty');

  // Shared state starts empty for a fresh session.
  const initial = service.getState(mx);
  assert.equal(initial.visitNumber, 1, 'a fresh session starts at visit 1');
  assert.equal(initial.planVersion, 0, 'a fresh session has no management plan version');
  assert.deepEqual(initial.currentManagementPlan, [], 'a fresh session has an empty management plan');

  service.setPatientSummary(mx, 'adult with hypertension and diabetes');
  service.setDifferential(mx, [{ condition: 'hypertension' }, { condition: 'diabetes' }]);
  service.setActiveProblems(mx, ['hypertension', 'diabetes']);
  const turn = { text: 'Should I start a new dose of lisinopril for hypertension?', visitNumber: 1 };
  const round = service.runRound(mx, turn, GUIDE_DOCS);

  assert.equal(round.rejected, false, 'a management round must be accepted');
  assert.equal(round.classification.needsManagement, true, 'a treatment/dose turn must be classified as management');
  assert.ok(round.classification.matchedKeywords.length > 0, 'classification must record the matched management keywords');
  assert.ok(round.mx, 'a management turn must invoke the slow Mx planner');
  assert.equal(round.stopReason, 'mx-plan-updated', 'a management round stops with mx-plan-updated');

  // Slow path: bounded queries, coarse retrieval, drafts, merge with citations.
  const queries = round.mx.queries;
  assert.ok(Array.isArray(queries) && queries.length > 0 && queries.length <= caps.queries,
    'Mx must generate 1..' + caps.queries + ' retrieval queries, got ' + JSON.stringify(queries));
  assert.equal(new Set(queries).size, queries.length, 'retrieval queries must be deduplicated');
  assert.ok(queries.some((query) => query.includes('hypertension')),
    'retrieval queries must be derived from the shared patient state, got ' + JSON.stringify(queries));

  const retrieved = round.mx.retrieved;
  assert.ok(Array.isArray(retrieved) && retrieved.length > 0 && retrieved.length <= caps.docs,
    'coarse retrieval must return 1..' + caps.docs + ' guideline documents, got ' + JSON.stringify(retrieved?.map((doc) => doc.id)));
  assert.equal(retrieved[0].id, 'ng136', 'the hypertension guideline must rank first for a hypertension case');
  assert.ok(!retrieved.some((doc) => doc.id === 'unrelated'), 'an irrelevant guideline must not be retrieved');
  for (let index = 1; index < retrieved.length; index += 1) {
    assert.ok(retrieved[index - 1].score >= retrieved[index].score, 'retrieval must be ordered by descending lexical score');
  }
  const expectedDrafts = Math.min(caps.drafts, retrieved.length);
  assert.equal(round.mx.draftCount, expectedDrafts,
    'Mx must draft min(K, retrieved) plans: expected ' + expectedDrafts + ', got ' + round.mx.draftCount);

  const retrievedIds = new Set(retrieved.map((doc) => doc.id));
  const cited = checkPlan(round.mx.plan, retrievedIds, caps, assert, 'runtime management');
  assert.ok(cited.size >= 2, 'merging drafts must keep citations from more than one retrieved guideline');

  const state = service.getState(mx);
  assert.deepEqual(state.currentManagementPlan, round.mx.plan, 'Mx must write its merged plan into shared agent state');
  assert.equal(state.planVersion, 1, 'the shared plan version must advance once per Mx round');
  assert.equal(round.dialogue.steps.length, STEP_NAMES.length, 'the dialogue chain must run its full step budget');
  assert.deepEqual(round.dialogue.steps.map((step) => step.step), STEP_NAMES,
    'the dialogue chain must execute plan-response -> generate-response -> refine-response in order');
  assert.equal(round.dialogue.final.refined, true, 'the dialogue chain must end with the refine step');
  assert.deepEqual(round.dialogue.final.planItemsReferenced, round.mx.plan.map((item) => item.action),
    'the dialogue side must read the management plan written into shared state');

  // Determinism: the same state and turn must reproduce the same plan.
  service.setPatientSummary(mx2, 'adult with hypertension and diabetes');
  service.setDifferential(mx2, [{ condition: 'hypertension' }, { condition: 'diabetes' }]);
  service.setActiveProblems(mx2, ['hypertension', 'diabetes']);
  const repeat = service.runRound(mx2, turn, GUIDE_DOCS);
  assert.deepEqual(repeat.mx.queries, queries, 'the same state and turn must produce the same retrieval queries');
  assert.deepEqual(repeat.mx.plan, round.mx.plan, 'the same state and turn must produce the same merged plan');

  // Input variation: a different patient state must change retrieval and plan.
  service.setPatientSummary(asthma, 'adult with asthma');
  service.setDifferential(asthma, [{ condition: 'asthma' }]);
  service.setActiveProblems(asthma, ['asthma']);
  const asthmaRound = service.runRound(asthma, { text: 'Should I start an inhaler for asthma?', visitNumber: 1 }, GUIDE_DOCS);
  assert.ok(asthmaRound.mx && asthmaRound.mx.plan.length > 0, 'the asthma case must produce a plan');
  assert.equal(asthmaRound.mx.plan[0].citations[0], 'ng28',
    'a different patient state must rank the asthma guideline first, got ' + JSON.stringify(asthmaRound.mx.plan[0]));
  assert.notDeepEqual(asthmaRound.mx.plan, round.mx.plan, 'different actual state must produce a different management plan');
  const asthmaQueries = asthmaRound.mx.queries.join(' ');
  assert.ok(asthmaQueries.includes('asthma') && !asthmaQueries.includes('hypertension'),
    'retrieval queries must follow the current session state, got ' + JSON.stringify(asthmaRound.mx.queries));

  // Fast path: a social turn still runs the chain but must not invoke Mx.
  const socialRound = service.runRound(social, { text: 'Thank you, goodbye.', visitNumber: 1 }, GUIDE_DOCS);
  assert.equal(socialRound.classification.needsManagement, false, 'a social turn must not be classified as management');
  assert.deepEqual(socialRound.classification.matchedKeywords, [], 'a social turn matches no management keyword');
  assert.equal(socialRound.mx, null, 'a social turn must not invoke the slow Mx planner');
  assert.equal(socialRound.stopReason, 'dialogue-only', 'a social round stops with dialogue-only');
  assert.equal(service.getState(social).planVersion, 0, 'a social turn must not bump the shared plan version');
  assert.equal(socialRound.dialogue.steps.length, STEP_NAMES.length, 'a social turn still runs the dialogue chain');
  assert.deepEqual(socialRound.dialogue.final.planItemsReferenced, [], 'an empty shared plan yields no referenced plan items');

  // Classification boundary: new results trigger management without trigger words.
  const resultsRound = service.runRound(results, { text: 'Here are my results.', visitNumber: 1, newResults: ['HbA1c 8.1%'] }, GUIDE_DOCS);
  assert.equal(resultsRound.classification.needsManagement, true, 'new clinical results must trigger management reasoning');
  assert.ok(resultsRound.classification.reasons.includes('new-results'), 'the trigger reason must be recorded');
  assert.equal(service.getState(results).planVersion, 1, 'the triggered Mx round must write a plan version');

  // Boundary: a follow-up visit alone must not force the slow path.
  service.advanceVisit(visit);
  assert.equal(service.getState(visit).visitNumber, 2, 'advanceVisit must advance the shared visit number');
  const visitRound = service.runRound(visit, { text: 'Thank you, goodbye.', visitNumber: 2 }, GUIDE_DOCS);
  assert.equal(visitRound.classification.isFollowUp, true, 'visit 2 must be treated as a follow-up');
  assert.equal(visitRound.classification.needsManagement, false, 'a follow-up visit alone must not force Mx');
  assert.equal(visitRound.mx, null, 'a follow-up visit without a management signal must not invoke Mx');

  // Boundary: Mx with no lexically relevant guideline yields an empty cited plan.
  const emptyRound = service.runRound(empty, { text: 'Please prescribe something unusual.', visitNumber: 1 }, GUIDE_DOCS);
  assert.equal(emptyRound.classification.needsManagement, true, 'a prescription turn must be classified as management');
  assert.equal(emptyRound.mx.draftCount, 0, 'no relevant guideline means no drafts, got ' + emptyRound.mx.draftCount);
  assert.deepEqual(emptyRound.mx.plan, [], 'no relevant guideline means an empty plan');
  assert.equal(service.getState(empty).planVersion, 1, 'the Mx round still advances the plan version when retrieval is empty');

  // Round budget: accept exactly the configured number, then stop.
  let accepted = 0;
  for (let index = 0; index < caps.rounds; index += 1) {
    const acceptedRound = service.runRound(budget, { text: 'Should I start a dose?', visitNumber: 1 }, GUIDE_DOCS);
    assert.equal(acceptedRound.rejected, false, 'round ' + (index + 1) + ' within the configured budget must be accepted');
    accepted += 1;
  }
  assert.equal(accepted, caps.rounds, 'the orchestrator must admit its full configured round budget');
  const overflow = service.runRound(budget, { text: 'Should I start a dose?', visitNumber: 1 }, GUIDE_DOCS);
  assert.equal(overflow.rejected, true, 'the orchestrator must stop after its configured round budget');
  assert.ok(String(overflow.reason).includes('round'), 'the rejection must record a round-budget reason, got ' + JSON.stringify(overflow.reason));
  assert.equal(service.getState(budget).rounds, caps.rounds, 'a rejected round must not be counted');

  // Trace: record round, dialogue steps, drafts, stop reason and the rejection.
  const trace = service.getTrace();
  assert.ok(Array.isArray(trace) && trace.length > 0, 'the orchestrator must expose its orchestration trace');
  assert.ok(trace.length <= caps.trace, 'the trace must stay bounded by maxTraceEntries');
  const traceMx = trace.filter((entry) => entry.sessionId === mx);
  const managementEntry = traceMx.find((entry) => entry.kind === 'round' && entry.needsManagement === true);
  assert.ok(managementEntry, 'the trace must record the management round of the driven session');
  assert.equal(managementEntry.stopReason, 'mx-plan-updated', 'the trace must record the round stop reason');
  const traceText = JSON.stringify(traceMx);
  for (const step of STEP_NAMES) {
    assert.ok(traceText.includes(step), 'the trace must record dialogue step ' + step);
  }
  assert.ok(/draft/i.test(traceText), 'the trace must record the drafted plans');
  assert.ok(trace.some((entry) => entry.kind === 'round-rejected'), 'the trace must record the budget rejection');

  // Real error boundaries of the installed service.
  assert.throws(() => service.getState(''), TypeError, 'an empty sessionId must be rejected');
  assert.throws(() => service.runRound(mx, 'not-a-turn', GUIDE_DOCS), TypeError, 'a non-object turn must be rejected');
  assert.throws(() => service.runRound(mx, turn, 'not-documents'), TypeError, 'non-array documents must be rejected');
  assert.throws(() => service.setDifferential(mx, 'not-an-array'), TypeError, 'a non-array differential must be rejected');

  return {
    covered: ['service-registration', 'dialogue-chain', 'mx-planner', 'shared-state', 'trace', 'budget', 'determinism', 'boundaries'],
    services: SERVICE_NAME,
    caps: { queries: caps.queries, drafts: caps.drafts, docs: caps.docs, items: caps.items, citations: caps.citations, rounds: caps.rounds },
    rounds: { mx: service.getState(mx).rounds, social: service.getState(social).rounds, budget: accepted },
  };
}

/**
 * Integration phase: a real DSH Agent turn must drive the mechanism, the
 * mechanism's classification must decide whether Mx runs, and the referenced
 * management plan must reach the real dialogue model call. Runs in a fresh
 * Profile; the native agent loop must stay intact.
 */
export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'orchestration', 'this Entry declares the orchestration role');
  const service = serviceOf(ctx, assert);
  assert.equal(typeof ctx.agents?.create, 'function', 'native agent registry must stay available (extension, not replacement)');
  assert.equal(typeof service.setGuidelineDocuments, 'function',
    'the host-driven path must accept the guideline corpus through setGuidelineDocuments(sessionId, documents)');
  assert.equal(typeof runTask, 'function', 'integration phase needs runTask');

  const evidence = {};

  const management = await runTask({
    prompt: 'Patient: I have hypertension. Should I start lisinopril now, and what dose?',
    responses: ['Understood. I will follow the current management plan.'],
    before(agent) {
      assert.equal(typeof agent?.id, 'string', 'a real Agent handle with a session id is required');
      assert.equal(typeof agent?.followup, 'function', 'the real Agent must expose the native turn interface');
      service.setPatientSummary(agent.id, 'adult with hypertension');
      service.setDifferential(agent.id, [{ condition: 'hypertension' }]);
      service.setActiveProblems(agent.id, ['hypertension']);
      service.setGuidelineDocuments(agent.id, GUIDE_DOCS);
      evidence.managementSessionId = agent.id;
    },
  });

  assert.ok(management.requests.length >= 1, 'the real turn must reach the model');
  assert.ok(management.events.some((event) => event.type === 'assistant/message'), 'the real turn must produce an assistant message');
  const managementText = management.requests.map(visibleText).join('\n---\n');
  const managementState = service.getState(evidence.managementSessionId);
  assert.equal(managementState.rounds, 1, 'exactly one orchestration round must be driven by one real patient turn, got ' + managementState.rounds);
  assert.equal(managementState.planVersion, 1, 'the real turn must write a management plan version into shared state');
  assert.ok(managementState.currentManagementPlan.length > 0, 'the real turn must write plan items into shared state');

  const managementTrace = service.getTrace().filter((entry) => entry.sessionId === evidence.managementSessionId);
  const managementEntry = managementTrace.find((entry) => entry.kind === 'round');
  assert.ok(managementEntry, 'the trace must record the round driven by the real turn');
  assert.equal(managementEntry.needsManagement, true, 'a real treatment/dose turn must be classified as management');
  assert.equal(managementEntry.stopReason, 'mx-plan-updated', 'the driven management round must stop with mx-plan-updated');
  const managementTraceText = JSON.stringify(managementEntry);
  for (const step of STEP_NAMES) {
    assert.ok(managementTraceText.includes(step), 'the real turn must drive dialogue step ' + step);
  }
  assert.ok(/draft/i.test(managementTraceText), 'the real turn must record the drafted plans in the trace');
  assert.ok(managementText.includes('ng136'),
    'the Mx plan and its guideline citation must be an input to the real dialogue model call; model-visible text was: ' + managementText.slice(0, 800));

  // Negative control: same corpus, same state, purely social patient turn.
  const social = await runTask({
    prompt: 'Thanks, goodbye.',
    responses: ['Goodbye.'],
    before(agent) {
      service.setPatientSummary(agent.id, 'adult with hypertension');
      service.setDifferential(agent.id, [{ condition: 'hypertension' }]);
      service.setGuidelineDocuments(agent.id, GUIDE_DOCS);
      evidence.socialSessionId = agent.id;
    },
  });

  assert.notEqual(evidence.socialSessionId, evidence.managementSessionId, 'the two real turns must use different real sessions');
  assert.ok(social.requests.length >= 1, 'the social real turn must reach the model');
  const socialState = service.getState(evidence.socialSessionId);
  assert.equal(socialState.rounds, 1, 'a social turn must still be processed by one orchestration round');
  assert.equal(socialState.planVersion, 0, 'a social turn must not write a management plan version');
  assert.deepEqual(socialState.currentManagementPlan, [], 'a social turn must not write management plan items');

  const socialTrace = service.getTrace().filter((entry) => entry.sessionId === evidence.socialSessionId);
  const socialEntry = socialTrace.find((entry) => entry.kind === 'round');
  assert.ok(socialEntry, 'the trace must record the social round');
  assert.equal(socialEntry.needsManagement, false, 'a social turn must not be classified as management');
  assert.equal(socialEntry.stopReason, 'dialogue-only', 'the social round must stop with dialogue-only');
  const socialTraceText = JSON.stringify(socialEntry);
  for (const step of STEP_NAMES) {
    assert.ok(socialTraceText.includes(step), 'the dialogue chain must still run for a real social turn: ' + step);
  }
  const socialText = social.requests.map(visibleText).join('\n---\n');
  assert.ok(!socialText.includes('ng136'),
    'a social turn must not inject a management plan into the dialogue call; model-visible text was: ' + socialText.slice(0, 800));

  return {
    covered: ['real-turn-drives-round', 'classification-decides-mx', 'plan-reaches-model-call', 'trace', 'native-loop-intact'],
    sessions: { management: evidence.managementSessionId, social: evidence.socialSessionId },
    modelRequests: { management: management.requests.length, social: social.requests.length },
    planVersion: { management: managementState.planVersion, social: socialState.planVersion },
  };
}