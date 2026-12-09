// LOCKED: false
// LOCKED: false
// Deterministic unit tests for the pure PHA routing/reflection/memory helpers,
// a wiring test of the native step hooks against the documented interfaces, and
// the real-context runtime check used by the harness.
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { apply, __test__ } from './index.mjs';

const {
  NEED_CATEGORIES,
  AGENT_IDS,
  DEFAULT_COLLABORATION_TABLE,
  SERVICE_NAME,
  ORCHESTRATION_CONTEXT_SOURCE,
  ORCHESTRATION_REVISION_SOURCE,
  classifyNeed,
  inferPrimaryGoal,
  decomposeQuery,
  planTurn,
  reflectOnSynthesis,
  createMemory,
  updateMemory,
  createOrchestratorService,
  validateCollaborationTable,
  messageText,
  sessionIdOf,
  extractAvailableData,
  lastAssistantText,
  renderOrchestrationContext,
  renderRevisionRequest,
  findRegisteredService
} = __test__;

const PROMPT = 'My sleep score was 74 last week and my steps averaged 8,000 per day. How can I improve my sleep routine?';
const DRAFT = 'How many steps did you take last week? I need that to tailor your routine.';
const REVISED = 'Your sleep score of 74 is close to your baseline; keep a consistent bedtime and a 20-minute wind-down routine.';

/* The unit tests must only be scheduled by the Node test runner: importing this
 * module for its runtimeCheck must not execute or register any test. */
const underTestRunner = process.env.NODE_TEST_CONTEXT !== undefined
  || process.argv[1] === fileURLToPath(import.meta.url);

/* ---------------------------------------------------------------- *
 * A minimal context/agent harness for unit-testing the step wiring.
 * It only implements the documented interfaces; the real context is
 * exercised by runtimeCheck below.
 * ---------------------------------------------------------------- */
function createStubContext() {
  const listeners = new Map();
  const services = new Map();
  return {
    reflect: { get: (name) => services.get(name) },
    get: (name) => services.get(name),
    provide: (name, value) => {
      services.set(name, value);
    },
    on: (event, listener) => {
      const list = listeners.get(event) || [];
      list.push(listener);
      listeners.set(event, list);
      return () => {
        const index = list.indexOf(listener);
        if (index >= 0) list.splice(index, 1);
      };
    },
    effect: () => () => {},
    logger: { warn: () => {} },
    listeners: (event) => listeners.get(event) || []
  };
}

function createStubAgent(sessionId, assistantTexts) {
  const agent = {
    id: sessionId,
    followups: [],
    session: {
      id: sessionId,
      header: { id: sessionId },
      deriveMessages: () => assistantTexts.map((text, index) => ({
        id: `${sessionId}-assistant-${index}`,
        role: 'assistant',
        content: [{ type: 'text', text }],
        source: { kind: 'model', provider: 'stub-provider', model: 'stub-model' }
      }))
    },
    followup(message) {
      agent.followups.push(message);
    }
  };
  return agent;
}

function userPromptMessage(text) {
  return { id: `prompt-${randomUUID()}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } };
}

if (underTestRunner) {
  /* -------------------------------------------------------------- *
   * Pure routing: four care-use journeys, primary goal, routing.
   * -------------------------------------------------------------- */
  test('classifies the four care-use journeys', () => {
    assert.equal(classifyNeed('What are the pros and cons of HIIT?').primaryCategory, 'general_health_knowledge');
    assert.equal(classifyNeed('How did my resting heart rate trend in the past month?').primaryCategory, 'personal_data_insights');
    assert.equal(classifyNeed('How can I improve my sleep routine?').primaryCategory, 'wellness_advice');
    assert.equal(classifyNeed('My throat is itchy and I have trouble swallowing.').primaryCategory, 'personal_medical_symptoms');
    assert.equal(classifyNeed('zzz qqq').primaryCategory, null);
  });

  test('infers the primary goal and keeps the query wording', () => {
    assert.equal(inferPrimaryGoal('What are the pros and cons of HIIT?'), 'what are the pros and cons of hiit?');
    assert.equal(inferPrimaryGoal('My throat is itchy and I have trouble swallowing.'), 'my throat is itchy and i have trouble swallowing.');
    assert.equal(inferPrimaryGoal('How can I improve my sleep routine? Extra'), 'how can i improve my sleep routine?');
  });

  test('routes a personal-data question to DS with DE support', () => {
    const plan = planTurn('How did my steps trend in the past month?');
    assert.equal(plan.mainAgent, 'DS');
    assert.deepEqual(plan.supportingAgents, ['DE']);
    assert.deepEqual(plan.subQueries.map((sub) => sub.agent), ['DS', 'DE']);
  });

  test('routes a general knowledge question to DE without support', () => {
    const plan = planTurn('What are the pros and cons of HIIT?');
    assert.equal(plan.mainAgent, 'DE');
    assert.deepEqual(plan.supportingAgents, []);
  });

  test('routes a coaching question to HC with data and domain support', () => {
    const plan = planTurn('How can I improve my sleep routine?');
    assert.equal(plan.mainAgent, 'HC');
    assert.deepEqual(plan.supportingAgents, ['DS', 'DE']);
  });

  test('routes symptom questions to DE with HC support', () => {
    const plan = planTurn('My throat is itchy and I have trouble swallowing.');
    assert.equal(plan.mainAgent, 'DE');
    assert.deepEqual(plan.supportingAgents, ['HC']);
  });

  test('decomposes a multi-need query into one sub-query per agent', () => {
    const plan = planTurn(PROMPT);
    assert.equal(plan.mainAgent, 'DS');
    assert.deepEqual(plan.supportingAgents, ['HC', 'DE']);
    const agents = plan.subQueries.map((sub) => sub.agent);
    assert.deepEqual(agents, ['DS', 'HC', 'DE']);
    assert.equal(new Set(agents).size, agents.length);
    for (const sub of plan.subQueries) assert.ok(sub.query.includes(PROMPT));
  });

  test('honours a custom collaboration table', () => {
    const table = DEFAULT_COLLABORATION_TABLE.map((row) => (row.category === 'personal_data_insights'
      ? { category: 'personal_data_insights', main: 'DE', supporting: ['HC'] }
      : row));
    const plan = planTurn('How did my steps trend in the past month?', { collaborationTable: table });
    assert.equal(plan.mainAgent, 'DE');
    assert.deepEqual(plan.supportingAgents, ['HC']);
    assert.deepEqual(plan.subQueries.map((sub) => sub.agent), ['DE', 'HC']);
  });

  test('rejects an invalid collaboration table', () => {
    assert.throws(() => validateCollaborationTable([]), TypeError);
    assert.throws(() => validateCollaborationTable([{ category: 'nope', main: 'DS', supporting: [] }]), TypeError);
    assert.throws(() => validateCollaborationTable([
      { category: 'personal_data_insights', main: 'DS', supporting: [] },
      { category: 'personal_data_insights', main: 'DE', supporting: [] }
    ]), TypeError);
    assert.throws(() => validateCollaborationTable([{ category: 'personal_data_insights', main: 'XX', supporting: [] }]), TypeError);
    assert.throws(() => validateCollaborationTable([{ category: 'personal_data_insights', main: 'DS', supporting: ['DS'] }]), TypeError);
  });

  test('rejects an empty query everywhere', () => {
    assert.throws(() => planTurn(''), TypeError);
    assert.throws(() => planTurn('   '), TypeError);
    assert.throws(() => classifyNeed(''), TypeError);
    assert.throws(() => decomposeQuery('', { main: 'DS', supporting: [] }), TypeError);
  });

  test('planning is deterministic', () => {
    assert.deepEqual(planTurn(PROMPT), planTurn(PROMPT));
    assert.deepEqual(planTurn(PROMPT).subQueries, planTurn(PROMPT).subQueries);
  });

  test('every agent id stays inside the declared vocabulary', () => {
    const plans = [
      planTurn(PROMPT),
      planTurn('What are the pros and cons of HIIT?'),
      planTurn('My throat is itchy and I have trouble swallowing.')
    ];
    for (const plan of plans) {
      assert.ok(AGENT_IDS.includes(plan.mainAgent));
      assert.ok(plan.supportingAgents.every((id) => AGENT_IDS.includes(id)));
      assert.ok(NEED_CATEGORIES.includes(plan.classification.primaryCategory));
    }
  });

  /* -------------------------------------------------------------- *
   * Self-query reflection.
   * -------------------------------------------------------------- */
  test('flags a draft that asks again for data the user already gave', () => {
    const verdict = reflectOnSynthesis(DRAFT, { availableData: ['my steps'] });
    assert.equal(verdict.needsRevision, true);
    assert.equal(verdict.complete, false);
    assert.ok(verdict.issues.some((issue) => issue.type === 'redundant_data_request'));
  });

  test('does not flag the same draft when the session holds no such data', () => {
    assert.equal(reflectOnSynthesis(DRAFT).needsRevision, false);
  });

  test('accepts a grounded synthesis', () => {
    const verdict = reflectOnSynthesis(REVISED, { availableData: ['my sleep', 'my steps'] });
    assert.deepEqual(
      { coherent: verdict.coherent, complete: verdict.complete, accurate: verdict.accurate },
      { coherent: true, complete: true, accurate: true }
    );
    assert.equal(verdict.needsRevision, false);
  });

  test('flags a synthesis that is too short', () => {
    const verdict = reflectOnSynthesis('ok.');
    assert.equal(verdict.coherent, false);
    assert.ok(verdict.issues.some((issue) => issue.type === 'insufficient_detail'));
    assert.equal(verdict.needsRevision, true);
  });

  test('rejects an empty synthesis', () => {
    assert.throws(() => reflectOnSynthesis(''), TypeError);
  });

  /* -------------------------------------------------------------- *
   * Per-session memory.
   * -------------------------------------------------------------- */
  test('memory dedupes insights, persists goals and counts turns', () => {
    let memory = createMemory();
    assert.deepEqual(memory, { insights: [], goals: [], barriers: [], preferences: [], turns: 0 });
    memory = updateMemory(memory, { insights: ['deep sleep was 12.7%'], goals: ['sleep better'] });
    memory = updateMemory(memory, { insights: ['deep sleep was 12.7%'], barriers: ['late caffeine'] });
    assert.deepEqual(memory.insights, ['deep sleep was 12.7%']);
    assert.deepEqual(memory.goals, ['sleep better']);
    assert.deepEqual(memory.barriers, ['late caffeine']);
    assert.equal(memory.turns, 2);
  });

  test('service memory is isolated per session and resettable', () => {
    const service = createOrchestratorService();
    const first = `session-${randomUUID()}`;
    const second = `session-${randomUUID()}`;
    service.recordTurn(first, { goals: ['walk 8k steps'] });
    assert.deepEqual(service.getMemory(first).goals, ['walk 8k steps']);
    assert.deepEqual(service.getMemory(second).goals, []);
    assert.ok(service.listSessions().includes(first));
    assert.ok(service.listSessions().includes(second));
    service.resetMemory(first);
    assert.deepEqual(service.getMemory(first), { insights: [], goals: [], barriers: [], preferences: [], turns: 0 });
    assert.throws(() => service.getMemory(''), TypeError);
  });

  /* -------------------------------------------------------------- *
   * Rendering helpers and the native step wiring.
   * -------------------------------------------------------------- */
  test('extracts the data the user already supplied', () => {
    assert.deepEqual(extractAvailableData(PROMPT), ['my steps', 'my sleep']);
    assert.deepEqual(extractAvailableData('hello'), []);
  });

  test('renders plan and memory into model-visible step context', () => {
    const plan = planTurn(PROMPT);
    const text = renderOrchestrationContext(
      plan,
      { insights: [], goals: ['sleep better'], barriers: [], preferences: [], turns: 2 },
      ['my steps']
    );
    for (const sub of plan.subQueries) assert.ok(text.includes(sub.query), `missing sub-query for ${sub.agent}`);
    assert.ok(text.includes('sleep better'));
    assert.ok(text.includes('my steps'));
    assert.ok(text.includes('recorded turns: 2'));
  });

  test('renders the reflection issues into the revision request', () => {
    const plan = planTurn(PROMPT);
    const verdict = reflectOnSynthesis(DRAFT, { availableData: ['my steps'] });
    const text = renderRevisionRequest(verdict, plan);
    assert.ok(text.includes('redundant_data_request'));
    assert.ok(text.includes(plan.primaryGoal));
  });

  test('lastAssistantText reads the session surface', () => {
    const agent = createStubAgent('surface-session', ['first answer.', 'final answer.']);
    assert.equal(lastAssistantText(agent.session), 'final answer.');
    assert.equal(lastAssistantText(undefined), '');
    assert.equal(sessionIdOf(agent), 'surface-session');
  });

  test('apply is idempotent and the step hooks carry plan, memory and revision', async () => {
    const ctx = createStubContext();
    const service = apply(ctx, {});
    assert.equal(typeof service.planTurn, 'function');
    assert.equal(ctx.reflect.get(SERVICE_NAME), service);
    // A second activation must reuse the registered service; the previous
    // version crashed with a duplicate-registration error here.
    assert.equal(apply(ctx, {}), service);

    const texts = [];
    const agent = createStubAgent('wiring-session', texts);
    service.recordTurn('wiring-session', { goals: ['sleep better'] });

    const preStep = ctx.listeners('agent/pre-step');
    const turnStopping = ctx.listeners('agent/turn-stopping');
    assert.equal(preStep.length, 1);
    assert.equal(turnStopping.length, 1);

    const decision = await preStep[0](
      { agent, messages: [userPromptMessage(PROMPT)], turn: 1, step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [] })
    );
    assert.equal(decision.kind, 'enter');
    const injected = decision.messages.at(-1);
    assert.equal(injected.source.kind, ORCHESTRATION_CONTEXT_SOURCE);
    const injectedText = messageText(injected);
    for (const sub of service.planTurn(PROMPT).subQueries) assert.ok(injectedText.includes(sub.query));
    assert.ok(injectedText.includes('sleep better'));

    // The first synthesis repeats a data request the user already answered.
    texts.push(DRAFT);
    turnStopping[0]({ agent, turn: 1, signal: new AbortController().signal });
    assert.equal(agent.followups.length, 1, 'reflection must request exactly one revision step');
    assert.equal(agent.followups[0].source.kind, ORCHESTRATION_REVISION_SOURCE);
    assert.ok(messageText(agent.followups[0]).includes('redundant_data_request'));

    // A grounded synthesis must not request another step (a loop would be a bug).
    texts.push(REVISED);
    turnStopping[0]({ agent, turn: 2, signal: new AbortController().signal });
    assert.equal(agent.followups.length, 1);
    assert.ok(service.getMemory('wiring-session').turns >= 2);
  });
}

/* ---------------------------------------------------------------- *
 * Real-context runtime check (called by the harness with the live ctx).
 * ---------------------------------------------------------------- */
export async function runtimeCheck(ctx, assertion, info = {}) {
  assertion.ok(ctx && ctx.reflect, 'real DSH context with reflect is required');
  if (info && info.role !== undefined) {
    assertion.equal(info.role, 'orchestration', `unexpected harness role for ${info.entryId}`);
  }

  let service = findRegisteredService(ctx);
  if (service === undefined) service = apply(ctx);
  assertion.ok(
    service && typeof service.planTurn === 'function',
    `${SERVICE_NAME} must be provided by the active plugin with a planTurn method`
  );
  for (const method of ['planTurn', 'reflectOnSynthesis', 'getMemory', 'recordTurn', 'resetMemory', 'listSessions']) {
    assertion.equal(typeof service[method], 'function', `${SERVICE_NAME}.${method} must be callable`);
  }

  // Re-activating the plugin on the live context used to throw a duplicate
  // registration error; it must now reuse the registered service.
  assertion.equal(apply(ctx), service, `${SERVICE_NAME} must not be registered twice on the active context`);

  const plan = service.planTurn('How did my steps trend in the past month?');
  assertion.equal(plan.mainAgent, 'DS');
  assertion.deepEqual(plan.subQueries.map((sub) => sub.agent), ['DS', 'DE']);
  assertion.equal(plan.classification.primaryCategory, 'personal_data_insights');

  const verdict = service.reflectOnSynthesis(DRAFT, { availableData: ['my steps'] });
  assertion.equal(verdict.needsRevision, true);
  assertion.ok(verdict.issues.some((issue) => issue.type === 'redundant_data_request'));
  assertion.equal(service.reflectOnSynthesis(REVISED, { availableData: ['my steps'] }).needsRevision, false);

  const first = `runtime-${randomUUID()}`;
  const second = `runtime-${randomUUID()}`;
  service.recordTurn(first, { goals: ['walk 8k steps'] });
  assertion.deepEqual(service.getMemory(first).goals, ['walk 8k steps']);
  assertion.deepEqual(service.getMemory(second).goals, []);
  assertion.ok(service.listSessions().includes(first));
  service.resetMemory(first);
  assertion.deepEqual(service.getMemory(first).goals, []);
}