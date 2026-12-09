// Independent host-behavior acceptance for the ChatDrug ReDF refinement loop.
//
// Paper control flow (ChatDrug, ReDF / conversation module):
//   x_c = generate(prompt_c)
//   if D(x_in, x_c; x_t) is satisfied -> stop and return x_c
//   else retrieve x_R (similar candidate with D true), build the next prompt
//   containing (x_c, x_R), and repeat, up to C rounds.
//   On budget exhaustion return the last valid candidate and mark it exhausted.
//
// This entry declares an orchestration extension service, not an AgentFactory
// replacement.  The integration phase therefore keeps the native DSH agent and
// uses its real follow-up turns as the candidate generator: the service's
// retry/termination decisions must cause real model requests, not merely mutate
// a state object.  The second request must carry the ReDF feedback prompt, the
// loop must stop after D accepts, and the next request must see the plugin's
// state section.  No imports from the entry, no inventory scan, no external
// model calls.

const SERVICE_NAME = 'chatdrug-refloop:orchestrator';
const SECTION_PREFIX = 'chatdrug-refloop:';
const TASK = 'make the molecule more soluble in water';
const LESS_SOLUBLE_TASK = 'make the molecule less soluble in water';

function textFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function textFromMessages(messages) {
  if (!Array.isArray(messages)) return '';
  return messages
    .map((message) => textFromContent(message?.content))
    .filter(Boolean)
    .join('\n');
}

function linesOf(text) {
  return String(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function hasLine(lines, predicate) {
  return lines.some((line) => predicate(line));
}

function isExitLine(line, reason) {
  return /exit|terminat|reason|status|状态|退出/i.test(line) && line.toLowerCase().includes(reason.toLowerCase());
}

function isRoundsLine(line, rounds) {
  return /round|轮次|回合/i.test(line) && new RegExp(`\\b${rounds}\\b`).test(line);
}

function isCandidateLine(line, candidate) {
  return /candidate|output|final|结果|候选/i.test(line) && line.includes(candidate);
}

function isRunLine(line, runId) {
  return /run|id|轮次/i.test(line) && line.includes(runId);
}

function pluginStateSections(assembly) {
  const sections = Array.isArray(assembly?.sections) ? assembly.sections : [];
  return sections.filter(
    (section) =>
      section &&
      typeof section.name === 'string' &&
      section.name.startsWith(SECTION_PREFIX) &&
      typeof section.text === 'string' &&
      section.text.trim().length > 0,
  );
}

function userTexts(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  const texts = [];
  for (const message of messages) {
    if (!message || String(message.role).toLowerCase() !== 'user') continue;
    const text = textFromContent(message?.content);
    if (text.trim().length > 0) texts.push(text);
  }
  return texts;
}

function requestText(request) {
  return textFromMessages(request?.messages);
}

async function withTimeout(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function lastAssistantText(session) {
  if (!session || typeof session.deriveMessages !== 'function') {
    throw new Error('real agent session with deriveMessages() is required');
  }
  const messages = session.deriveMessages();
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role !== 'assistant') continue;
    const text = textFromContent(messages[i].content).trim();
    if (text) return text;
  }
  return '';
}

function assembledStateLines(assembly) {
  const sections = pluginStateSections(assembly);
  if (sections.length === 0) return null;
  return linesOf(sections[0].text);
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(typeof entryId, 'string', 'entryId must be a string');
  assert.ok(entryId.length > 0, 'entryId must not be empty');
  assert.equal(role, 'orchestration', 'this entry must run in the orchestration role');
  assert.ok(ctx && typeof ctx === 'object', 'real DSH runtime context is required');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, `service ${SERVICE_NAME} is not registered (plugin load failure?)`);
  assert.equal(typeof service.run, 'function', 'service.run must be a function');
  assert.equal(typeof service.status, 'function', 'service.status must be a function');
  assert.ok(Number.isInteger(service.defaultMaxRounds), 'defaultMaxRounds must be an integer');
  assert.ok(
    service.defaultMaxRounds >= 1 && service.defaultMaxRounds <= 16,
    `defaultMaxRounds out of bounds: ${service.defaultMaxRounds}`,
  );

  // Missing collaborators and an invalid budget must be rejected, not silently
  // converted into a one-shot no-op.
  await assert.rejects(
    service.run({ input: 'CCO', taskPrompt: TASK }),
    Error,
    'run without generate/feedback/retrieve must reject',
  );
  await assert.rejects(
    service.run({ input: 'CCO', taskPrompt: TASK, maxRounds: 0 }),
    Error,
    'maxRounds=0 must reject',
  );
  // A budget above the hosted bound may either be rejected or clamped; either
  // way it must never drive an unbounded number of real generations.
  let highBudgetRejected = false;
  let highBudgetGenerations = 0;
  let highBudgetResult;
  try {
    highBudgetResult = await service.run({
      input: 'CCO',
      taskPrompt: TASK,
      maxRounds: 99,
      generate: async () => {
        highBudgetGenerations += 1;
        return 'HIGH';
      },
      feedback: async () => false,
      retrieve: async () => ({ value: 'HIGHREF' }),
    });
  } catch {
    highBudgetRejected = true;
  }
  if (!highBudgetRejected) {
    assert.ok(highBudgetGenerations <= 16, 'maxRounds above the hard bound must be clamped or rejected');
    assert.ok(highBudgetResult.rounds <= 16, 'clamped high budget must report at most 16 rounds');
    assert.equal(highBudgetResult.exitReason, 'exhausted', 'clamped high budget must terminate exhausted');
  }

  // Satisfied run: round 1 is rejected by D, retrieval supplies x_R, round 2
  // is accepted.  The call order proves the ReDF control flow.
  const order = [];
  const generateCalls = [];
  const feedbackCalls = [];
  const retrieveCalls = [];
  const satisfied = await service.run({
    input: 'CCO',
    taskPrompt: TASK,
    maxRounds: 3,
    generate: async (args) => {
      generateCalls.push(args);
      order.push(`generate:${args.round}`);
      return args.round === 1 ? 'CCN' : 'CCO';
    },
    feedback: async (args) => {
      feedbackCalls.push(args);
      order.push(`feedback:${args.candidate}`);
      return args.candidate === 'CCO';
    },
    retrieve: async (args) => {
      retrieveCalls.push(args);
      order.push(`retrieve:${args.candidate}`);
      return { value: 'CC(=O)O' };
    },
  });

  assert.deepEqual(
    order,
    ['generate:1', 'feedback:CCN', 'retrieve:CCN', 'generate:2', 'feedback:CCO'],
    'satisfied run must generate, judge, retrieve, generate, judge and stop',
  );
  assert.equal(satisfied.exitReason, 'satisfied', 'accepted candidate must exit satisfied');
  assert.equal(satisfied.rounds, 2, 'satisfied run must report two executed rounds');
  assert.equal(satisfied.finalCandidate, 'CCO', 'satisfied run must return the accepted candidate');
  assert.equal(generateCalls.length, 2, 'satisfied run must generate exactly two candidates');
  assert.equal(feedbackCalls.length, 2, 'satisfied run must judge exactly two candidates');
  assert.equal(retrieveCalls.length, 1, 'satisfied run must retrieve once');
  assert.ok(
    generateCalls[0].prompt.includes(TASK) && generateCalls[0].prompt.includes('CCO'),
    'round 1 prompt must contain the task and the input molecule',
  );
  assert.ok(
    generateCalls[1].prompt.includes('CCN') &&
      generateCalls[1].prompt.includes('CC(=O)O') &&
      generateCalls[1].prompt.includes(TASK),
    'second prompt must contain the rejected candidate, the retrieved reference, and the task',
  );
  assert.equal(feedbackCalls[0].input, 'CCO', 'feedback must receive the original input');
  assert.equal(feedbackCalls[0].candidate, 'CCN', 'feedback must receive round 1 candidate');
  assert.equal(feedbackCalls[0].taskPrompt, TASK, 'feedback must receive the task prompt');
  assert.equal(feedbackCalls[1].candidate, 'CCO', 'feedback must receive round 2 candidate');
  assert.equal(retrieveCalls[0].input, 'CCO', 'retrieval must receive the original input');
  assert.equal(retrieveCalls[0].candidate, 'CCN', 'retrieval must receive the rejected candidate');

  const satisfiedStatus = await service.status();
  assert.equal(satisfiedStatus.lastExitReason, 'satisfied', 'status must expose satisfied exit');
  assert.equal(satisfiedStatus.lastRounds, 2, 'status must expose two rounds');
  assert.equal(satisfiedStatus.lastFinalCandidate, 'CCO', 'status must expose the accepted candidate');
  assert.ok(
    typeof satisfiedStatus.lastRunId === 'string' && satisfiedStatus.lastRunId.length > 0,
    'status must expose the run id',
  );

  const satisfiedAssembly = await ctx.systemPrompt.assemble({});
  const satisfiedSections = pluginStateSections(satisfiedAssembly);
  assert.equal(satisfiedSections.length, 1, 'exactly one plugin-prefixed refinement state section');
  const satisfiedLines = linesOf(satisfiedSections[0].text);
  assert.ok(hasLine(satisfiedLines, (line) => isRunLine(line, satisfied.runId)), 'section must expose the run id');
  assert.ok(hasLine(satisfiedLines, (line) => isExitLine(line, 'satisfied')), 'section must expose satisfied');
  assert.ok(hasLine(satisfiedLines, (line) => isRoundsLine(line, 2)), 'section must expose two rounds');
  assert.ok(hasLine(satisfiedLines, (line) => isCandidateLine(line, 'CCO')), 'section must expose the accepted candidate');

  // Exhausted run: C=2, D rejects both candidates.  No second retrieval and no
  // third model generation may happen; the last valid candidate is returned.
  const exhaustedOrder = [];
  const exhaustedPrompts = [];
  const exhausted = await service.run({
    input: 'CCC',
    taskPrompt: LESS_SOLUBLE_TASK,
    maxRounds: 2,
    generate: async ({ round, prompt }) => {
      exhaustedPrompts.push(prompt);
      exhaustedOrder.push(`generate:${round}`);
      return round === 1 ? 'BAD1' : 'BAD2';
    },
    feedback: async ({ candidate }) => {
      exhaustedOrder.push(`feedback:${candidate}`);
      return false;
    },
    retrieve: async ({ candidate }) => {
      exhaustedOrder.push(`retrieve:${candidate}`);
      return { value: 'GOODREF' };
    },
  });

  assert.deepEqual(
    exhaustedOrder,
    ['generate:1', 'feedback:BAD1', 'retrieve:BAD1', 'generate:2', 'feedback:BAD2'],
    'exhausted run must not retrieve after the final round',
  );
  assert.equal(exhausted.exitReason, 'exhausted', 'budget exhaustion must be marked exhausted');
  assert.equal(exhausted.rounds, 2, 'exhausted run must report the full budget');
  assert.equal(exhausted.finalCandidate, 'BAD2', 'exhausted run must return the last valid candidate');
  assert.ok(
    exhaustedPrompts[1].includes('BAD1') && exhaustedPrompts[1].includes('GOODREF'),
    'exhausted second prompt must contain the rejected candidate and retrieved reference',
  );

  const exhaustedStatus = await service.status();
  assert.equal(exhaustedStatus.lastExitReason, 'exhausted', 'status must expose exhausted exit');
  assert.equal(exhaustedStatus.lastRounds, 2, 'status must expose two rounds');
  assert.equal(exhaustedStatus.lastFinalCandidate, 'BAD2', 'status must expose the last valid candidate');

  const exhaustedAssembly = await ctx.systemPrompt.assemble({});
  const exhaustedSections = pluginStateSections(exhaustedAssembly);
  assert.equal(exhaustedSections.length, 1, 'exactly one plugin-prefixed state section after exhaustion');
  const exhaustedLines = linesOf(exhaustedSections[0].text);
  assert.ok(hasLine(exhaustedLines, (line) => isRunLine(line, exhausted.runId)), 'section must expose the new run id');
  assert.ok(hasLine(exhaustedLines, (line) => isExitLine(line, 'exhausted')), 'section must expose exhausted');
  assert.ok(hasLine(exhaustedLines, (line) => isRoundsLine(line, 2)), 'section must expose two rounds');
  assert.ok(hasLine(exhaustedLines, (line) => isCandidateLine(line, 'BAD2')), 'section must expose the last valid candidate');

  // C=1 boundary: one generation, one judgment, no retrieval.
  let boundaryRetrieveCalled = false;
  const oneRound = await service.run({
    input: 'CCC',
    taskPrompt: LESS_SOLUBLE_TASK,
    maxRounds: 1,
    generate: async () => 'ONLY',
    feedback: async () => false,
    retrieve: async () => {
      boundaryRetrieveCalled = true;
      return { value: 'SHOULD-NOT-BE-USED' };
    },
  });
  assert.equal(oneRound.exitReason, 'exhausted', 'C=1 with rejection must exhaust immediately');
  assert.equal(oneRound.rounds, 1, 'C=1 must execute exactly one round');
  assert.equal(oneRound.finalCandidate, 'ONLY', 'C=1 must return the single candidate');
  assert.equal(boundaryRetrieveCalled, false, 'C=1 must not retrieve after the last allowed round');

  const oneRoundStatus = await service.status();
  assert.equal(oneRoundStatus.lastExitReason, 'exhausted', 'status must expose C=1 exhaustion');
  assert.equal(oneRoundStatus.lastRounds, 1, 'status must expose one round');
  assert.equal(oneRoundStatus.lastFinalCandidate, 'ONLY', 'status must expose the single candidate');

  // Retrieval failure boundary: the loop must stop with the last valid
  // candidate, not generate a prompt with an empty reference.  The exact exit
  // label is not part of the declared interface, so only require a non-success
  // terminal reason and a truthful state section.
  let emptyRetrieveCalls = 0;
  const noRetrieval = await service.run({
    input: 'CCC',
    taskPrompt: LESS_SOLUBLE_TASK,
    maxRounds: 3,
    generate: async () => 'BAD',
    feedback: async () => false,
    retrieve: async () => {
      emptyRetrieveCalls += 1;
      return null;
    },
  });
  assert.equal(emptyRetrieveCalls, 1, 'retrieval must be attempted once');
  assert.equal(noRetrieval.rounds, 1, 'empty retrieval must stop after the current round');
  assert.equal(noRetrieval.finalCandidate, 'BAD', 'empty retrieval must preserve the last valid candidate');
  assert.notEqual(noRetrieval.exitReason, 'satisfied', 'empty retrieval must not be reported as satisfied');

  const noRetrievalStatus = await service.status();
  assert.equal(noRetrievalStatus.lastRounds, 1, 'status must expose the empty-retrieval round');
  assert.equal(noRetrievalStatus.lastFinalCandidate, 'BAD', 'status must expose the preserved candidate');
  assert.notEqual(noRetrievalStatus.lastExitReason, 'satisfied', 'status must not report empty retrieval as satisfied');

  const noRetrievalAssembly = await ctx.systemPrompt.assemble({});
  const noRetrievalSections = pluginStateSections(noRetrievalAssembly);
  assert.equal(noRetrievalSections.length, 1, 'exactly one plugin-prefixed state section after retrieval failure');
  const noRetrievalLines = linesOf(noRetrievalSections[0].text);
  assert.ok(
    hasLine(noRetrievalLines, (line) => isExitLine(line, noRetrieval.exitReason)),
    'state section must expose the actual retrieval-failure exit reason',
  );
  assert.ok(
    hasLine(noRetrievalLines, (line) => isCandidateLine(line, 'BAD')),
    'state section must expose the preserved candidate after retrieval failure',
  );
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(typeof entryId, 'string', 'entryId must be a string');
  assert.ok(entryId.length > 0, 'entryId must not be empty');
  assert.equal(role, 'orchestration', 'this entry must run in the orchestration role');
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the real runTask host adapter');
  assert.ok(ctx && typeof ctx === 'object', 'real DSH integration context is required');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, `service ${SERVICE_NAME} is not registered (plugin load failure?)`);
  assert.equal(typeof service.run, 'function', 'service.run must be a function');
  assert.equal(typeof service.status, 'function', 'service.status must be a function');

  let agentRef = null;
  let loopResult = null;
  const generatePrompts = [];
  const feedbackCandidates = [];
  const retrieveCandidates = [];

  const task = await runTask({
    prompt: 'Report the refinement state that is visible in your context.',
    responses: [
      'CCN',
      'CCCl',
      'Refinement state: satisfied after 2 rounds with final candidate CCCl.',
    ],
    before: async (agent) => {
      agentRef = agent;
      assert.ok(agent && typeof agent === 'object', 'before must receive the real native agent');
      assert.equal(typeof agent.id, 'string', 'native agent id must be available');
      assert.ok(agent.session && typeof agent.session === 'object', 'native agent session must be available');
      assert.equal(typeof agent.followup, 'function', 'native agent followup must be available');
      assert.equal(typeof agent.whenIdle, 'function', 'native agent whenIdle must be available');
      assert.equal(
        typeof agent.session.deriveMessages,
        'function',
        'native session must expose derived messages for candidate extraction',
      );

      // The service's generate step drives a real DSH follow-up turn.  The
      // service, not this adapter, decides whether a second candidate turn is
      // needed and what feedback prompt that turn receives.
      loopResult = await service.run({
        input: 'CCO',
        taskPrompt: TASK,
        maxRounds: 2,
        generate: async ({ round, prompt }) => {
          generatePrompts.push({ round, prompt });
          await agent.followup({
            id: globalThis.crypto.randomUUID(),
            role: 'user',
            content: [{ type: 'text', text: prompt }],
            source: { kind: 'user' },
          });
          await withTimeout(agent.whenIdle(), 15000, `candidate generation round ${round}`);
          const candidate = lastAssistantText(agent.session).trim();
          assert.ok(candidate.length > 0, `round ${round} must produce assistant text`);
          return candidate;
        },
        feedback: async ({ candidate }) => {
          feedbackCandidates.push(candidate);
          return candidate === 'CCCl';
        },
        retrieve: async ({ candidate }) => {
          retrieveCandidates.push(candidate);
          return { value: 'CCO-ref' };
        },
      });

      assert.equal(loopResult.exitReason, 'satisfied', 'integration loop must accept round 2');
      assert.equal(loopResult.rounds, 2, 'integration loop must execute two rounds');
      assert.equal(loopResult.finalCandidate, 'CCCl', 'integration loop must return round 2 candidate');
      assert.equal(generatePrompts.length, 2, 'integration loop must drive exactly two candidate turns');
      assert.equal(feedbackCandidates.length, 2, 'integration loop must judge both candidates');
      assert.equal(retrieveCandidates.length, 1, 'integration loop must retrieve exactly once');
      assert.equal(retrieveCandidates[0], 'CCN', 'integration retrieval must receive the rejected candidate');
      assert.ok(
        generatePrompts[0].prompt.includes(TASK) && generatePrompts[0].prompt.includes('CCO'),
        'first real candidate turn prompt must contain the task and input',
      );
      assert.ok(
        generatePrompts[1].prompt.includes('CCN') && generatePrompts[1].prompt.includes('CCO-ref'),
        'second real candidate turn prompt must contain the rejected candidate and retrieval evidence',
      );
    },
    after: async (agent, result) => {
      assert.equal(agent, agentRef, 'after must receive the same native agent');
      assert.ok(loopResult, 'the loop must have completed before the report turn');

      const requests = Array.isArray(result?.requests) ? result.requests : [];
      const events = Array.isArray(result?.events) ? result.events : [];
      assert.equal(
        requests.length,
        3,
        'the service must drive exactly two candidate model requests plus the report request',
      );
      assert.ok(events.length > 0, 'the agent task must emit session events');
      assert.ok(events.some((event) => event.type === 'turn/start'), 'the agent must start a real turn');
      assert.ok(events.some((event) => event.type === 'turn/end'), 'the agent must end a real turn');

      const texts = requests.map(requestText);
      assert.ok(
        texts[0].includes(TASK) && texts[0].includes('CCO'),
        'first model request must contain the task and input molecule',
      );

      const feedbackPrompt =
        userTexts(result.requests[1]).find(
          (text) => text.includes('CCN') && text.includes('CCO-ref'),
        ) ?? '';
      assert.ok(feedbackPrompt.length > 0, 'second model request must contain a user ReDF feedback prompt');
      assert.ok(feedbackPrompt.includes('CCN'), 'feedback prompt must contain the rejected round-1 candidate CCN');
      assert.ok(feedbackPrompt.includes('CCO-ref'), 'feedback prompt must contain the retrieved reference');
      assert.ok(feedbackPrompt.toLowerCase().includes(TASK.toLowerCase()), 'feedback prompt must retain the task');

      assert.ok(
        texts[2].includes('Report the refinement state'),
        'third model request must contain the report prompt',
      );
      const reportLines = linesOf(texts[2]);
      assert.ok(
        hasLine(reportLines, (line) => isExitLine(line, 'satisfied')),
        'third model request must expose the satisfied exit reason in the plugin section',
      );
      assert.ok(
        hasLine(reportLines, (line) => isRoundsLine(line, 2)),
        'third model request must expose the two executed rounds in the plugin section',
      );
      assert.ok(
        hasLine(reportLines, (line) => isCandidateLine(line, 'CCCl')),
        'third model request must expose the final candidate in the plugin section',
      );
      assert.ok(
        hasLine(reportLines, (line) => isRunLine(line, loopResult.runId)),
        'third model request must expose the loop run id',
      );
      assert.equal(
        reportLines.filter((line) => line.includes(loopResult.runId)).length,
        1,
        'the plugin state run id must appear exactly once in the selected model request',
      );

      // The two candidate responses must really be the model outputs consumed
      // by the loop; the final assistant text is the separate report turn.
      const derived = agent.session.deriveMessages();
      const assistantTexts = derived
        .filter((message) => message?.role === 'assistant')
        .map((message) => textFromContent(message.content).trim())
        .filter(Boolean);
      assert.ok(assistantTexts.length >= 3, 'the session must contain two candidate replies and the report reply');
      assert.ok(assistantTexts[0].includes('CCN'), 'first assistant reply must be the round 1 candidate');
      assert.ok(assistantTexts[1].includes('CCCl'), 'second assistant reply must be the round 2 candidate');
      assert.ok(
        assistantTexts[assistantTexts.length - 1].includes('satisfied'),
        'last assistant reply must be the report turn after the loop',
      );

      const status = await service.status();
      assert.equal(status.lastRunId, loopResult.runId, 'status must expose the integration run id');
      assert.equal(status.lastExitReason, 'satisfied', 'status must remain satisfied after the report turn');
      assert.equal(status.lastRounds, 2, 'status must remain at two rounds after the report turn');
      assert.equal(status.lastFinalCandidate, 'CCCl', 'status must remain at the final candidate after the report turn');

      const assembly = await ctx.systemPrompt.assemble({});
      const sections = pluginStateSections(assembly);
      assert.equal(sections.length, 1, 'exactly one plugin-prefixed state section after the integration run');
      const lines = linesOf(sections[0].text);
      assert.ok(hasLine(lines, (line) => isRunLine(line, loopResult.runId)), 'assembly must expose the integration run id');
      assert.ok(hasLine(lines, (line) => isExitLine(line, 'satisfied')), 'assembly must expose satisfied');
      assert.ok(hasLine(lines, (line) => isRoundsLine(line, 2)), 'assembly must expose two rounds');
      assert.ok(hasLine(lines, (line) => isCandidateLine(line, 'CCCl')), 'assembly must expose the final candidate');
    },
  });

  assert.ok(task && Array.isArray(task.requests), 'runTask must return real model requests');
  assert.equal(task.requests.length, 3, 'integration task must return exactly three model requests');
  assert.ok(Array.isArray(task.events) && task.events.length > 0, 'runTask must return real session events');
  assert.ok(agentRef, 'integration must have exercised a real native agent');

  const finalStatus = await service.status();
  assert.equal(finalStatus.lastExitReason, 'satisfied', 'final service state must be satisfied');
  assert.equal(finalStatus.lastRounds, 2, 'final service state must record two rounds');
  assert.equal(finalStatus.lastFinalCandidate, 'CCCl', 'final service state must record the final candidate');
}