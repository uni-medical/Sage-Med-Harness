// LOCKED: false
// Independent acceptance checks for the EHRAgent-style code-plan loop extension.
// No imports from the plugin, its tests, the CLI, or any mock DSH host.
// The orchestration extension must keep the native AgentFactory and expose a
// uniquely named service plus a model-visible system-prompt policy section.

const SERVICE_NAME = 'ehrAgentLoop';
const SECTION_NAME = 'ehrAgentLoop.policy';
const POLICY_MARKERS = [
  'Code-plan loop policy:',
  'execute it, and on failure revise the plan using the execution error',
  'emits TERMINATE',
  'step budget is exhausted',
  'Prefer fixing root causes over surface string edits',
];

function resolveService(ctx) {
  try {
    const direct = ctx && ctx[SERVICE_NAME];
    if (direct && typeof direct.run === 'function') return direct;
  } catch {
    // Fall through to the public ctx.get lookup below.
  }
  try {
    if (ctx && typeof ctx.get === 'function') {
      const viaGet = ctx.get(SERVICE_NAME);
      if (viaGet && typeof viaGet.run === 'function') return viaGet;
    }
  } catch {
    // Report absence through the caller's assertion.
  }
  return undefined;
}

// Collect only model-visible text from messages[].content. Do not recursively
// scan source metadata: it can duplicate the same context under other keys.
function requestText(request) {
  const chunks = [];
  for (const message of request?.messages ?? []) {
    const content = message?.content;
    if (typeof content === 'string') {
      chunks.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (typeof block === 'string') {
        chunks.push(block);
        continue;
      }
      if (
        block &&
        typeof block === 'object' &&
        typeof block.text === 'string' &&
        (block.type === 'text' || block.type === undefined)
      ) {
        chunks.push(block.text);
      }
    }
  }
  return chunks.join('\n');
}

function countOccurrences(text, needle) {
  if (!needle) return 0;
  return text.split(needle).length - 1;
}

function assertPolicySection(assert, assembled) {
  const sections = (assembled?.sections ?? []).filter((section) => section.name === SECTION_NAME);
  assert.equal(sections.length, 1, 'the prefixed orchestration policy section must be registered exactly once');
  const text = sections[0].text;
  assert.equal(typeof text, 'string');
  for (const marker of POLICY_MARKERS) {
    assert.ok(text.includes(marker), `policy section is missing mechanism marker: ${marker}`);
  }
  return text;
}

/**
 * Runtime phase: real installed profile, real host services, no model calls.
 * Verifies the Algorithm 1 control skeleton (initial plan, execute, debug,
 * termination, step cap), prompt composition inputs, validation boundaries,
 * and that the policy text is present in the real assembled prompt.
 */
export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'orchestration', 'this entry must be reviewed as an orchestration extension');
  const service = resolveService(ctx);
  assert.ok(service, 'orchestration service ehrAgentLoop must be provided in the real profile');
  assert.equal(typeof service.run, 'function', 'ehrAgentLoop must expose run(input)');
  assert.equal(service.defaultMaxSteps, 10, 'the declared default step budget is 10');

  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'real systemPrompt.assemble is required');
  const assembled = await ctx.systemPrompt.assemble({});
  const policyText = assertPolicySection(assert, assembled);

  // Planner input composition: the five declared planning-prompt inputs must
  // reach the injected planner unchanged, and a falsy successful answer must be
  // preserved rather than treated as failure.
  let firstPlannerInput;
  const first = await service.run({
    question: 'Which admissions used aspirin?',
    metadata: ['admissions: HADM_ID, SUBJECT_ID'],
    toolDefinitions: ['LoadDB', 'FilterDB', 'GetValue'],
    examples: [{ question: 'count aspirin prescriptions', knowledge: ['prescriptions'] }],
    knowledge: ['aspirin is stored in the prescriptions table'],
    planner: (parts) => {
      firstPlannerInput = parts;
      return 'rows = LoadDB("admissions")';
    },
    executor: () => ({ status: 'success', answer: 0 }),
    debugger: () => {
      throw new Error('debugger must not run after a successful execution');
    },
    maxSteps: 4,
  });
  assert.ok(firstPlannerInput, 'planner callback must receive the plan prompt parts');
  assert.deepEqual(firstPlannerInput.metadata, ['admissions: HADM_ID, SUBJECT_ID']);
  assert.deepEqual(firstPlannerInput.toolDefinitions, ['LoadDB', 'FilterDB', 'GetValue']);
  assert.deepEqual(firstPlannerInput.examples, [{ question: 'count aspirin prescriptions', knowledge: ['prescriptions'] }]);
  assert.equal(firstPlannerInput.question, 'Which admissions used aspirin?');
  assert.deepEqual(firstPlannerInput.knowledge, ['aspirin is stored in the prescriptions table']);
  assert.equal(first.status, 'solved');
  assert.equal(first.answer, 0, 'a falsy but valid answer must be preserved');
  assert.equal(first.steps, 1);
  assert.equal(first.error, undefined);

  // Input variation: changing metadata/knowledge must change what the planner
  // sees, while a TERMINATE token in the executor output stops the loop.
  let secondPlannerInput;
  let terminateDebugCalls = 0;
  const second = await service.run({
    question: 'How many ICU stays ended in CSRU?',
    metadata: ['icustays: SUBJECT_ID, OUTTIME'],
    toolDefinitions: ['LoadDB', 'SQLInterpreter'],
    examples: [{ question: 'count rows', knowledge: ['icustays'] }],
    knowledge: ['CSRU is a FIRST_CAREUNIT value'],
    planner: (parts) => {
      secondPlannerInput = parts;
      return 'answer = SQLInterpreter("select count(*) from icustays")';
    },
    executor: () => ({ output: '39\nTERMINATE' }),
    debugger: () => {
      terminateDebugCalls += 1;
      return 'unreachable';
    },
    maxSteps: 4,
  });
  assert.notDeepEqual(secondPlannerInput.metadata, firstPlannerInput.metadata);
  assert.notDeepEqual(secondPlannerInput.knowledge, firstPlannerInput.knowledge);
  assert.equal(secondPlannerInput.question, 'How many ICU stays ended in CSRU?');
  assert.equal(second.status, 'solved');
  assert.equal(second.steps, 1, 'TERMINATE output must stop after the first execution');
  assert.equal(terminateDebugCalls, 0);

  // Interactive coding: execute C(0), hand the real error and prior code to the
  // debugger for C(1), execute C(1), and stop on success. Order is load-bearing.
  const trace = [];
  const interactive = await service.run({
    question: 'What is the maximum total hospital cost for a diagnosis?',
    planner: () => 'cost = LoadDB("cost").filter(ICD9_CODE)',
    executor: (code) => {
      trace.push({ kind: 'executor', code });
      if (code === 'cost = LoadDB("cost").filter(HADM_ID)') {
        return { status: 'success', answer: 42 };
      }
      return { status: 'error', error: 'no column named ICD9_CODE in cost' };
    },
    debugger: ({ question, code, result, step }) => {
      trace.push({ kind: 'debugger', question, code, error: result.error, step });
      return 'cost = LoadDB("cost").filter(HADM_ID)';
    },
    maxSteps: 5,
  });
  assert.deepEqual(
    trace.map((entry) => entry.kind),
    ['executor', 'debugger', 'executor'],
    'the loop must execute, debug once, then execute the revised code',
  );
  assert.equal(trace[0].code, 'cost = LoadDB("cost").filter(ICD9_CODE)');
  assert.equal(trace[1].code, 'cost = LoadDB("cost").filter(ICD9_CODE)');
  assert.equal(trace[1].error, 'no column named ICD9_CODE in cost');
  assert.equal(trace[1].question, 'What is the maximum total hospital cost for a diagnosis?');
  assert.equal(typeof trace[1].step, 'number');
  assert.equal(trace[2].code, 'cost = LoadDB("cost").filter(HADM_ID)');
  assert.equal(interactive.status, 'solved');
  assert.equal(interactive.answer, 42);
  assert.equal(interactive.steps, 2);
  assert.equal(interactive.history.length, 2, 'history must retain one entry per execution');
  assert.equal(interactive.history[0].code, 'cost = LoadDB("cost").filter(ICD9_CODE)');
  assert.equal(interactive.history[0].result.error, 'no column named ICD9_CODE in cost');
  assert.equal(interactive.history[1].code, 'cost = LoadDB("cost").filter(HADM_ID)');
  assert.equal(interactive.history[1].result.answer, 42);

  // Step cap: exactly maxSteps executions, maxSteps-1 debugger calls, and the
  // last real execution error is surfaced as unsolved.
  let cappedExecutions = 0;
  let cappedDebugCalls = 0;
  const capped = await service.run({
    question: 'keep failing',
    planner: () => 'code_0',
    executor: () => {
      cappedExecutions += 1;
      return { status: 'error', error: `failure ${cappedExecutions}` };
    },
    debugger: ({ step }) => {
      cappedDebugCalls += 1;
      return `code_${step}`;
    },
    maxSteps: 3,
  });
  assert.equal(cappedExecutions, 3);
  assert.equal(cappedDebugCalls, 2);
  assert.equal(capped.status, 'unsolved');
  assert.equal(capped.steps, 3);
  assert.equal(capped.error, 'failure 3');
  assert.equal(capped.answer, undefined);
  assert.equal(capped.history.length, 3);

  // Default budget: run() without maxSteps uses the service's declared budget.
  let defaultExecutions = 0;
  const defaultRun = await service.run({
    question: 'default budget',
    planner: () => 'code_0',
    executor: () => {
      defaultExecutions += 1;
      return { status: 'error', error: 'still broken' };
    },
    debugger: ({ step }) => `code_${step}`,
  });
  assert.equal(defaultExecutions, service.defaultMaxSteps);
  assert.equal(defaultRun.steps, service.defaultMaxSteps);
  assert.equal(defaultRun.status, 'unsolved');

  // A non-object executor result is a real failure, not a silent success. It is
  // fed back for another round and ultimately reported as an execution error.
  const malformed = await service.run({
    question: 'malformed result',
    planner: () => 'code_0',
    executor: () => null,
    debugger: ({ step }) => `code_${step}`,
    maxSteps: 2,
  });
  assert.equal(malformed.status, 'unsolved');
  assert.equal(malformed.steps, 2);
  assert.match(malformed.error, /non-object/i);

  // Validation boundaries: invalid input cannot silently start a loop.
  await assert.rejects(
    () => service.run({ question: '', planner: () => 'c', executor: () => ({ terminate: true }), debugger: () => 'c' }),
    TypeError,
    'an empty question must be rejected',
  );
  await assert.rejects(
    () => service.run({ question: 'q', planner: () => '   ', executor: () => ({ terminate: true }), debugger: () => 'c' }),
    TypeError,
    'an empty planner result must be rejected',
  );
  await assert.rejects(
    () => service.run({ question: 'q', planner: () => 'c', executor: () => ({ status: 'error', error: 'boom' }), debugger: () => '  ' }),
    TypeError,
    'an empty debugger result must be rejected instead of exhausting the loop silently',
  );
  await assert.rejects(
    () => service.run({ question: 'q', planner: () => 'c', executor: () => ({}), debugger: () => 'c', maxSteps: 0 }),
    RangeError,
    'maxSteps must be a positive integer',
  );

  assert.ok(policyText.length > 0);
}

/**
 * Integration phase: a separate fresh real DSH Profile. The native Agent is
 * created by the host's public agents.create path inside runTask; before()
 * proves the orchestration service is visible and functional from the real
 * Agent scope, and after() proves the policy section reached the actual
 * model-visible request exactly once and that a complete real turn occurred.
 */
export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'orchestration');
  assert.equal(typeof runTask, 'function', 'integration phase must provide runTask');
  const service = resolveService(ctx);
  assert.ok(service, 'ehrAgentLoop must be registered in the fresh integration profile');

  const taskPrompt =
    'Apply the EHR code-plan loop policy: execute the plan, debug one execution error, ' +
    'and report whether the loop is solved and how many executions occurred.';
  const taskAnswer = 'The code-plan loop is solved after 2 executions.';
  let observedLoop;
  let observedCalls;

  const result = await runTask({
    prompt: taskPrompt,
    responses: [taskAnswer],
    before: async (agent) => {
      assert.ok(agent, 'runTask must expose the real Agent');
      assert.equal(typeof agent.id, 'string');
      assert.ok(agent.session, 'the real Agent must own a real session');
      assert.equal(agent.session.id, agent.id);
      assert.equal(typeof agent.session.header?.cwd, 'string');
      assert.ok(agent.session.header.cwd.startsWith('/'), 'session.header.cwd must be the real absolute working directory');
      assert.equal(typeof agent.session.append, 'function');
      assert.equal(typeof agent.ctx, 'object');
      for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
        assert.equal(typeof agent[method], 'function', `native AgentFactory contract is missing agent.${method}`);
      }

      const agentService = resolveService(agent.ctx);
      assert.ok(agentService, 'the orchestration service must be reachable from the real Agent scope');
      const calls = [];
      observedLoop = await agentService.run({
        question: 'How many rows are in table t?',
        metadata: ['t: id, value'],
        toolDefinitions: ['LoadDB'],
        examples: [{ question: 'count rows in t', knowledge: ['t is an EHR table'] }],
        knowledge: ['t is an EHR table'],
        planner: (parts) => {
          calls.push('planner');
          assert.equal(parts.question, 'How many rows are in table t?');
          assert.deepEqual(parts.metadata, ['t: id, value']);
          assert.deepEqual(parts.knowledge, ['t is an EHR table']);
          return 'count = LoadDB("t")';
        },
        executor: (code) => {
          calls.push('executor:' + code);
          if (code === 'count = len(LoadDB("t"))') return { status: 'success', answer: 2 };
          return { status: 'error', error: 'LoadDB returns a table; wrap it with len()' };
        },
        debugger: ({ code, result: failure, step }) => {
          calls.push('debugger');
          assert.equal(code, 'count = LoadDB("t")');
          assert.match(failure.error, /wrap it with len/);
          assert.equal(typeof step, 'number');
          return 'count = len(LoadDB("t"))';
        },
        maxSteps: 3,
      });
      observedCalls = calls;
      assert.deepEqual(
        calls,
        ['planner', 'executor:count = LoadDB("t")', 'debugger', 'executor:count = len(LoadDB("t"))'],
        'the real Agent-scoped service must execute the declared interactive-coding loop',
      );
      assert.equal(observedLoop.status, 'solved');
      assert.equal(observedLoop.answer, 2);
      assert.equal(observedLoop.steps, 2);
      assert.equal(observedLoop.history.length, 2);
    },
    after: async (agent, { requests, events } = {}) => {
      assert.ok(Array.isArray(requests) && requests.length > 0, 'a real model request must be captured');
      assert.ok(Array.isArray(events) && events.length > 0, 'real session events must be captured');

      const realAssembled = await ctx.systemPrompt.assemble({});
      const sectionText = assertPolicySection(assert, realAssembled);

      const firstRequestText = requestText(requests[0]);
      assert.ok(firstRequestText.includes(taskPrompt), 'the actual task prompt must be model-visible');
      assert.ok(
        firstRequestText.includes(sectionText),
        'the real assembled policy section text must be present in the first model request',
      );
      for (const marker of POLICY_MARKERS) {
        assert.equal(
          countOccurrences(firstRequestText, marker),
          1,
          `policy marker must appear exactly once in the first request body: ${marker}`,
        );
      }
      assert.ok(
        countOccurrences(firstRequestText, 'Prefer fixing root causes over surface string edits') === 1,
        'the root-cause debugging instruction must not be duplicated in one request',
      );

      assert.ok(events.some((event) => event.type === 'turn/start'), 'real turn must start');
      assert.ok(events.some((event) => event.type === 'assistant/message'), 'real assistant message must be recorded');
      assert.ok(events.some((event) => event.type === 'turn/end'), 'real turn must end');

      assert.ok(observedLoop, 'the service loop must have run before the task turn');
      assert.deepEqual(observedCalls, [
        'planner',
        'executor:count = LoadDB("t")',
        'debugger',
        'executor:count = len(LoadDB("t"))',
      ]);
      assert.equal(typeof agent.whenIdle, 'function');
    },
  });

  assert.ok(result.requests.length > 0);
  assert.ok(result.events.length > 0);
}