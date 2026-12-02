// LOCKED: false
// Independent acceptance for the PHA-style orchestration entry.
// Runtime: exercises the installed, prefixed orchestration service only.
// Integration: proves the orchestrator's routing/memory/reflection decisions
// actually drive a real DSH agent turn (not merely exist as callable helpers).
import { randomUUID } from 'node:crypto';

const SERVICE_NAME = 'phaOrchestratorService';

const COLLABORATION_TABLE = [
  { category: 'general_health_knowledge', main: 'DE', supporting: [] },
  { category: 'personal_data_insights', main: 'DS', supporting: ['DE'] },
  { category: 'wellness_advice', main: 'HC', supporting: ['DS', 'DE'] },
  { category: 'personal_medical_symptoms', main: 'DE', supporting: ['HC'] }
];

/** Text blocks of one request, taken only from messages[].content. */
function requestText(request) {
  const lines = [];
  for (const message of request?.messages ?? []) {
    const content = message?.content;
    if (typeof content === 'string') {
      lines.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') lines.push(block.text);
    }
  }
  return lines.join('\n');
}

/** Persisted assistant text: assistant/message keeps its body under data.message.content. */
function assistantTexts(events) {
  const out = [];
  for (const event of events ?? []) {
    if (event?.type !== 'assistant/message') continue;
    const content = event.data?.message?.content;
    if (typeof content === 'string') out.push(content);
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') out.push(block.text);
      }
    }
  }
  return out;
}

function messageOf(error) {
  return error && typeof error.message === 'string' ? error.message : String(error);
}

/**
 * Resolve the orchestration service the plugin actually provides. The declared
 * name is preferred; another declared orchestration-named service is accepted so
 * the entry may rename its interface without weakening the behaviour checks.
 */
function resolveOrchestrator(ctx) {
  const candidates = [];
  try {
    const direct = ctx.reflect.get(SERVICE_NAME);
    if (direct) candidates.push({ name: SERVICE_NAME, service: direct });
  } catch {
    // not provided under the historical name
  }
  let declared = [];
  try {
    declared = Object.keys(ctx.reflect.props ?? {});
  } catch {
    declared = [];
  }
  for (const name of declared) {
    if (name === SERVICE_NAME || !/orchestr/i.test(name)) continue;
    let value;
    try {
      value = ctx.reflect.get(name);
    } catch {
      continue;
    }
    if (value) candidates.push({ name, service: value });
  }
  return candidates.find(({ service }) => typeof service?.planTurn === 'function') ?? candidates[0] ?? { name: null, service: undefined };
}

/** Deterministic orchestration service: routing, decomposition, reflection, memory. */
export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.ok(ctx && ctx.reflect, 'real DSH context with reflect is required');
  assert.equal(role, 'orchestration', `unexpected harness role for ${entryId}`);

  const { name: serviceName, service } = resolveOrchestrator(ctx);
  assert.ok(
    service && typeof service.planTurn === 'function',
    `no orchestration service providing planTurn is registered (expected ${SERVICE_NAME} or another declared orchestration service)`
  );
  for (const method of ['planTurn', 'reflectOnSynthesis', 'recordTurn', 'getMemory', 'resetMemory', 'listSessions']) {
    assert.equal(typeof service[method], 'function', `${serviceName}.${method} must be callable`);
  }

  const failures = [];
  const check = (label, fn) => {
    try {
      fn();
    } catch (error) {
      failures.push(`${label}: ${messageOf(error)}`);
    }
  };

  check('CUJ1 knowledge routes to domain expert', () => {
    const plan = service.planTurn('What are the pros and cons of HIIT?');
    assert.equal(plan.mainAgent, 'DE');
    assert.deepEqual(plan.supportingAgents, []);
    assert.equal(plan.primaryGoal, 'what are the pros and cons of hiit?');
  });

  check('CUJ2 personal data routes to DS with DE support', () => {
    const plan = service.planTurn('How did my steps impact my resting heart rate in the past month?');
    assert.equal(plan.mainAgent, 'DS');
    assert.ok(plan.supportingAgents.includes('DE'));
    assert.ok(plan.subQueries.length >= 2);
    assert.deepEqual(plan.subQueries.map((s) => s.agent), ['DS', 'DE']);
    assert.ok(plan.subQueries.every((s) => typeof s.query === 'string' && s.query.length > 0));
  });

  check('CUJ3 wellness advice routes to HC with DS/DE support', () => {
    const plan = service.planTurn('What time should I go to bed to improve my sleep?');
    assert.equal(plan.mainAgent, 'HC');
    assert.ok(plan.supportingAgents.includes('DS'));
    assert.ok(plan.supportingAgents.includes('DE'));
    assert.ok(plan.subQueries.length >= 2);
  });

  check('CUJ4 symptoms route to DE with HC support', () => {
    const plan = service.planTurn('My throat is itchy and I have trouble swallowing. What might be going on?');
    assert.equal(plan.mainAgent, 'DE');
    assert.ok(plan.supportingAgents.includes('HC'));
    assert.ok(plan.primaryGoal.startsWith('my throat is itchy and i have trouble swallowing.'));
  });

  check('distinct needs select distinct main agents', () => {
    const mains = [
      service.planTurn('What are the pros and cons of HIIT?').mainAgent,
      service.planTurn('How did my steps impact my resting heart rate in the past month?').mainAgent,
      service.planTurn('What time should I go to bed to improve my sleep?').mainAgent
    ];
    assert.ok(new Set(mains).size >= 2, `routing did not vary with need: ${mains.join(',')}`);
  });

  check('multi-need query decomposes across agents', () => {
    const plan = service.planTurn('I want to understand my sleep data last week and know how I can improve my sleep.');
    assert.ok(plan.supportingAgents.length >= 1);
    assert.ok(plan.subQueries.length >= 2);
    const agents = new Set(plan.subQueries.map((s) => s.agent));
    assert.ok(agents.size >= 2, `multi-need decomposition stayed single-agent: ${[...agents].join(',')}`);
  });

  check('configured collaboration table drives routing', () => {
    const table = COLLABORATION_TABLE.map((row) =>
      row.category === 'wellness_advice' ? { category: row.category, main: 'DE', supporting: [] } : row
    );
    const plan = service.planTurn('What time should I go to bed to improve my sleep?', { collaborationTable: table });
    assert.equal(plan.mainAgent, 'DE', 'route must follow the collaboration table passed to the service');
  });

  check('invalid collaboration table is rejected', () => {
    assert.throws(
      () => service.planTurn('How can I improve my sleep?', { collaborationTable: [{ category: 'bogus', main: 'DS', supporting: [] }] }),
      TypeError
    );
  });

  check('planning is deterministic', () => {
    const a = service.planTurn('How did my steps impact my resting heart rate in the past month?');
    const b = service.planTurn('How did my steps impact my resting heart rate in the past month?');
    assert.deepEqual(a, b);
  });

  check('empty query is rejected', () => {
    assert.throws(() => service.planTurn(''), TypeError);
    assert.throws(() => service.planTurn('   '), TypeError);
  });

  check('reflection flags redundant data requests', () => {
    const verdict = service.reflectOnSynthesis('How many steps did you take last week?', { availableData: ['my steps'] });
    assert.equal(verdict.complete, false);
    assert.equal(verdict.needsRevision, true);
    assert.ok(verdict.issues.some((issue) => issue.type === 'redundant_data_request'));
  });

  check('reflection outcome depends on available data', () => {
    const withData = service.reflectOnSynthesis('How many steps did you take last week?', { availableData: ['my steps'] });
    const withoutData = service.reflectOnSynthesis('How many steps did you take last week?', { availableData: [] });
    assert.notEqual(withData.complete, withoutData.complete);
    assert.equal(withoutData.needsRevision, false);
  });

  check('reflection passes a grounded synthesis', () => {
    const verdict = service.reflectOnSynthesis(
      'Your average deep sleep was 89 minutes with a standard deviation of 19.2 minutes.',
      { availableData: ['my sleep'] }
    );
    assert.equal(verdict.coherent, true);
    assert.equal(verdict.complete, true);
    assert.equal(verdict.accurate, true);
    assert.equal(verdict.needsRevision, false);
  });

  check('reflection flags short synthesis as incoherent', () => {
    const verdict = service.reflectOnSynthesis('ok.', {});
    assert.equal(verdict.coherent, false);
    assert.ok(verdict.issues.some((issue) => issue.type === 'insufficient_detail'));
  });

  check('reflection rejects empty synthesis', () => {
    assert.throws(() => service.reflectOnSynthesis(''), TypeError);
  });

  check('per-session memory persists, deduplicates and isolates', () => {
    const first = `pha-runtime-a-${randomUUID()}`;
    const second = `pha-runtime-b-${randomUUID()}`;
    service.recordTurn(first, { insights: ['deep sleep low'], goals: ['sleep better'] });
    const afterSecond = service.recordTurn(first, { insights: ['deep sleep low', 'readiness low'], barriers: ['late bedtime'] });
    assert.deepEqual(afterSecond.insights, ['deep sleep low', 'readiness low']);
    assert.deepEqual(afterSecond.goals, ['sleep better']);
    assert.deepEqual(afterSecond.barriers, ['late bedtime']);
    assert.equal(afterSecond.turns, 2);
    service.recordTurn(second, { preferences: ['morning workouts'] });
    assert.deepEqual(service.getMemory(second).preferences, ['morning workouts']);
    assert.deepEqual(service.getMemory(first).insights, ['deep sleep low', 'readiness low']);
    assert.ok(service.listSessions().includes(first));
    service.resetMemory(first);
    assert.equal(service.listSessions().includes(first), false);
    assert.deepEqual(service.getMemory(first).insights, []);
    service.resetMemory(second);
  });

  check('memory rejects empty session ids', () => {
    assert.throws(() => service.getMemory(''), TypeError);
    assert.throws(() => service.recordTurn('', {}), TypeError);
  });

  assert.equal(failures.length, 0, `orchestrator runtime behaviour failures (${failures.length}):\n- ${failures.join('\n- ')}`);
}

/**
 * Integration: one real agent turn. The orchestrator plan and session memory
 * must be present in the model-visible turn context, and a synthesis that
 * fails the self-query reflection must drive a revision model call before the
 * revised text is surfaced.
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration', `unexpected harness role for ${entryId}`);
  assert.ok(ctx && ctx.reflect, 'real DSH context with reflect is required');

  const { name: serviceName, service } = resolveOrchestrator(ctx);
  assert.ok(
    service && typeof service.planTurn === 'function',
    `no orchestration service providing planTurn is registered in the integration profile ` +
      `(expected ${SERVICE_NAME} or another declared orchestration service)`
  );
  assert.ok(serviceName, 'orchestration service property name must be resolvable');

  const prompt = 'My sleep score was 74 last week and my steps averaged 8,000 per day. How can I improve my sleep routine?';
  const MEMORY_TOKEN = 'pha_memory_goal_token_7f3a';
  const DRAFT = 'How many steps did you take last week? I need that to tailor your routine.';
  const REVISED = 'Your sleep score of 74 is close to your baseline; keep a consistent bedtime and a 20-minute wind-down routine.';

  const plan = service.planTurn(prompt);
  assert.ok(plan.subQueries.length >= 1, 'orchestrator produced no sub-queries for the task prompt');
  const expectedVerdict = service.reflectOnSynthesis(DRAFT, { availableData: ['my steps'] });
  assert.equal(expectedVerdict.needsRevision, true, 'reflection must flag the draft as a redundant data request');

  let sessionId = null;
  const before = async (agent) => {
    assert.ok(agent && agent.session, 'before() must receive the real agent with a session');
    sessionId = String(agent.id ?? agent.session.header?.id ?? '');
    assert.ok(sessionId.length > 0, 'real agent session identity is required to address orchestration memory');
    service.recordTurn(sessionId, { goals: [MEMORY_TOKEN], insights: ['deep sleep 12.7%'] });
    assert.deepEqual(service.getMemory(sessionId).goals, [MEMORY_TOKEN]);
  };

  const after = async (agent, { requests, events }) => {
    let toolNames = [];
    try {
      const definitions = await ctx.tools.definitions(agent);
      toolNames = (definitions ?? []).map((definition) => definition?.name).filter(Boolean);
    } catch {
      toolNames = [];
    }
    const firstText = requestText(requests?.[0]);
    const allText = (requests ?? []).map(requestText).join('\n');
    const memory = service.getMemory(sessionId);
    const surfaced = assistantTexts(events);

    const failures = [];
    const check = (label, fn) => {
      try {
        fn();
      } catch (error) {
        failures.push(`${label}: ${messageOf(error)}`);
      }
    };

    check('real agent turn produced model requests and an assistant reply', () => {
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'no model request was made');
      assert.ok(firstText.length > 0, 'first model request carried no text content');
      assert.ok(surfaced.length >= 1, 'no assistant/message event was persisted');
    });

    check('orchestration route and sub-queries drive the turn context', () => {
      const visible = plan.subQueries.some((sub) => allText.includes(sub.query));
      assert.ok(
        visible,
        `model-visible context never carried the orchestrator plan (main=${plan.mainAgent}, ` +
          `supporting=${plan.supportingAgents.join(',') || 'none'}); discovered tools: ${toolNames.join(',') || 'none'}`
      );
    });

    check('session memory recorded by the orchestrator reaches the model', () => {
      assert.ok(allText.includes(MEMORY_TOKEN), 'recorded session goal was absent from the model-visible context');
    });

    check('reflection drives a revision model call and the revised text is surfaced', () => {
      assert.ok(
        (requests ?? []).length >= 2,
        `reflection verdict needsRevision=true did not cause a revision model call (requests=${(requests ?? []).length})`
      );
      const last = surfaced[surfaced.length - 1] ?? '';
      assert.ok(last.includes('consistent bedtime'), 'the revised synthesis is not the last surfaced assistant message');
      assert.equal(last.includes('How many steps did you take last week?'), false, 'the redundant draft stayed surfaced');
    });

    check('memory survives the completed turn', () => {
      assert.ok(memory.goals.includes(MEMORY_TOKEN));
      assert.ok(memory.turns >= 1);
    });

    assert.equal(failures.length, 0, `orchestration integration failures (${failures.length}):\n- ${failures.join('\n- ')}`);
  };

  const result = await runTask({ prompt, responses: [DRAFT, REVISED], before, after });
  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask must return {requests,events}');
}