// LOCKED: false
/**
 * Independent host-behaviour acceptance for the BioMaster-style sequential
 * orchestration entry (role: orchestration).
 *
 * Paper basis (BioMaster, bioRxiv 2025.01.23.634608): the Plan agent decomposes
 * the user goal into indivisible steps (tools / inputs / expectedOutputs); each
 * step then runs Task -> Debug -> Check. Debug decides success or returns repair
 * instructions and iterates (bounded attempts, the paper uses 5); Check verifies
 * output existence, non-emptiness and naming against the plan and either
 * advances to the next step or sends the step back to Debug; the loop terminates
 * on success or on exhausted attempts. These decisions are exactly "what runs
 * next", so they must drive real DSH execution, not only a manually polled
 * object.
 *
 * Accepted integration surface (see review.json -> controlFlow):
 *   - service `biomasterOrchestrator` on the host context, readable through
 *     ctx.reflect.get('biomasterOrchestrator');
 *   - service methods start(plan)->state, step(runId,outcome)->state,
 *     get(runId)->state, checkOutputs(runId,observed)->{ok,problems},
 *     list()/listRuns()->state[]; state carries runId/status/phase/stepIndex/
 *     steps/debugAttempts/events (event.action in
 *     task|debug|check|advance|fail);
 *   - a model-visible tool `biomaster_orchestrate` (ctx.tools.register) whose
 *     result the ReAct loop feeds into the next model request. Arguments:
 *       plan?: {goal, steps:[{id?,description,tools[],inputs?,expectedOutputs[]}]}
 *         -> validates the plan, starts a run for the calling agent, returns
 *            {runId,status,phase,stepId,stepIndex,totalSteps}
 *       outcome?: {success:boolean, checkOk?:boolean}
 *         -> applies one stage outcome to the current run, returns
 *            {runId,status,phase,action,debugAttempts,stepId,stepIndex,...}
 *       observed?: [{path, size?}]
 *         -> Check-stage observation of expectedOutputs; failures report
 *            `problems` (MISSING_OUTPUT / EMPTY_OUTPUT)
 *       runId?: string -> target run (default: the calling agent's latest run)
 *     Invalid plan / unknown run must fail without mutating any run.
 * No external model request is made; runtimeCheck drives the real registered
 * service and integrationCheck drives a deterministic real Agent turn.
 */

const SERVICE_NAMES = ['biomasterOrchestrator', 'biomaster_orchestrator', 'biomaster-orchestrator'];
const TOOL_NAME = 'biomaster_orchestrate';

function method(svc, names) {
  for (const name of names) {
    if (svc && typeof svc[name] === 'function') return svc[name].bind(svc);
  }
  return null;
}

function getService(ctx) {
  for (const name of SERVICE_NAMES) {
    try {
      const value = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get(name) : undefined;
      if (value) return value;
    } catch {
      /* service not registered under this name */
    }
  }
  for (const name of SERVICE_NAMES) {
    try {
      const value = ctx[name];
      if (value) return value;
    } catch {
      /* not injectable here */
    }
  }
  return undefined;
}

function listRuns(svc) {
  const fn = method(svc, ['list', 'listRuns', 'runs']);
  if (!fn) return null;
  const value = fn();
  return Array.isArray(value) ? value : null;
}

function runIdOf(state) {
  if (!state || typeof state !== 'object') return undefined;
  return state.runId ?? state.id ?? state.run?.id;
}

function stepsOf(state) {
  if (!state || typeof state !== 'object') return [];
  return Array.isArray(state.steps) ? state.steps : [];
}

function outputsOf(step) {
  if (!step || typeof step !== 'object') return [];
  return Array.isArray(step.expectedOutputs) ? step.expectedOutputs : Array.isArray(step.outputs) ? step.outputs : [];
}

function eventsOf(state) {
  return state && Array.isArray(state.events) ? state.events : [];
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => (typeof block === 'string' ? block : block && typeof block.text === 'string' ? block.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/** Text blocks of one captured model request, without collecting source metadata strings. */
function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  return messages.map((message) => textOf(message && message.content)).join('\n');
}

function escapeRe(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function distinctToken(text) {
  const tokens = String(text || '').match(/[A-Za-z][A-Za-z0-9_]{7,}/g) || [];
  tokens.sort((a, b) => b.length - a.length);
  return tokens[0] || String(text || '').trim().slice(0, 24);
}

async function expectReject(fn, assert, label) {
  let rejected = false;
  try {
    await fn();
  } catch {
    rejected = true;
  }
  assert.ok(rejected, label);
}

function planOf(goal, ids) {
  return {
    goal,
    steps: ids.map((id) => ({
      id,
      description: `run planned step ${id}`,
      tools: [`tool-${id}`],
      inputs: [`${id}.in`],
      expectedOutputs: [`${id}.out`],
    })),
  };
}

/** Real host profile: the registered service must implement plan validation, the
 *  Task->Debug->Check loop, the bounded retry/termination thresholds, output
 *  checks (existence/non-empty/naming) and a readable event trace. */
export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'orchestration');
  assert.ok(ctx && typeof ctx === 'object', 'real host context is required');

  const svc = getService(ctx);
  assert.ok(svc, `host must expose the registered service (${SERVICE_NAMES.join(' / ')}); ctx.reflect.get returned nothing`);

  const start = method(svc, ['start', 'startRun', 'createRun']);
  const step = method(svc, ['step', 'advance', 'applyOutcome']);
  const get = method(svc, ['get', 'getRun']);
  const check = method(svc, ['checkOutputs', 'check', 'verifyOutputs']);
  assert.ok(start, 'service.start(plan) must exist');
  assert.ok(step, 'service.step(runId, outcome) must exist');
  assert.ok(get, 'service.get(runId) must exist');
  assert.ok(check, 'service.checkOutputs(runId, observed) must exist');

  // Prompt contribution is part of the host-visible contract of this plugin.
  const assembled = await ctx.systemPrompt.assemble({});
  const sections = Array.isArray(assembled && assembled.sections) ? assembled.sections : [];
  const promptSection = sections.find(
    (s) => /biomaster|orchestrat/i.test(String(s && s.name)) || /biomaster|orchestrat/i.test(String((s && s.text) || '')),
  );
  assert.ok(promptSection, 'system prompt must carry the orchestration protocol section');

  // Plan validation boundaries: invalid plans must be rejected, never executed.
  await expectReject(() => start({ goal: '', steps: [] }), assert, 'plan without a goal must be rejected');
  await expectReject(() => start({ goal: 'g', steps: [] }), assert, 'plan without steps must be rejected');
  await expectReject(
    () => start(planOf('g', ['same', 'same'])),
    assert,
    'plan with duplicate step ids must be rejected',
  );

  // Task -> Debug -> Check -> advance across two planned steps -> completed.
  const plan = planOf('preprocess Hi-C reads', ['align', 'pairs']);
  let state = await start(plan);
  const runId = runIdOf(state);
  assert.ok(typeof runId === 'string' && runId.length > 0, 'start must return a readable run id');
  assert.equal(state.status, 'running');
  assert.equal(stepsOf(state).length, 2, 'both planned steps must be normalized into the run');

  state = await step(runId, { success: true });
  assert.equal(state.phase, 'debug', 'Task success must hand the step to Debug');
  state = await step(runId, { success: true });
  assert.equal(state.phase, 'check', 'Debug success must hand the step to Check');
  state = await step(runId, { success: true, checkOk: true });
  assert.equal(state.phase, 'task', 'Check success must start the next planned step');
  assert.equal(state.stepIndex, 1, 'the run must advance exactly one planned step');
  state = await step(runId, { success: true });
  state = await step(runId, { success: true });
  state = await step(runId, { success: true, checkOk: true });
  assert.equal(state.status, 'completed', 'after the last step the run must complete');
  assert.equal(stepsOf(state).length, 2);
  const trace = eventsOf(state);
  assert.equal(trace.length, 6, `six stage outcomes must yield six trace events, got ${trace.length}`);
  const traceText = JSON.stringify(trace);
  assert.match(traceText, /align/, 'event trace must identify step 1');
  assert.match(traceText, /pairs/, 'event trace must identify step 2');
  assert.match(traceText, /debug/i);
  assert.match(traceText, /check/i);
  assert.match(traceText, /advance/i);
  const ended = await get(runId);
  assert.equal(ended.status, 'completed', 'completed status must be readable from the service');
  assert.equal(eventsOf(ended).length, 6, 'the trace must stay readable after completion');

  // Check stage: naming match, non-empty and existence against the plan.
  const checkState = await start(planOf('check outputs', ['align']));
  const checkRunId = runIdOf(checkState);
  assert.ok(checkRunId, 'the second run must expose its id');
  const firstStep = stepsOf(checkState)[0];
  assert.deepEqual(outputsOf(firstStep), ['align.out'], 'step expectedOutputs must survive normalization');
  const ok = await check(checkRunId, [{ path: 'align.out', size: 64 }]);
  assert.equal(ok.ok, true, 'existing non-empty expected output must pass the Check stage');
  const empty = await check(checkRunId, [{ path: 'align.out', size: 0 }]);
  assert.equal(empty.ok, false, 'empty output must fail the Check stage');
  assert.match(JSON.stringify(empty.problems || []), /EMPTY/i, `empty output problem must be reported, got ${JSON.stringify(empty.problems)}`);
  const wrongName = await check(checkRunId, [{ path: 'align.out.bai', size: 8 }]);
  assert.equal(wrongName.ok, false, 'a differently named output must fail the Check stage');
  assert.match(JSON.stringify(wrongName.problems || []), /MISSING/i, `naming mismatch must be reported as missing, got ${JSON.stringify(wrongName.problems)}`);

  // Bounded retries: the failure count must equal the configured debug budget + 1.
  const budget = Number.isInteger(svc.maxDebugAttempts) ? svc.maxDebugAttempts : null;
  let failing = await start(planOf('always failing step', ['alone']));
  const failingId = runIdOf(failing);
  assert.ok(failingId, 'failing run must expose its id');
  let failures = 0;
  while (failing.status === 'running' && failures < 12) {
    failing = await step(failingId, { success: false });
    failures += 1;
  }
  assert.equal(failing.status, 'failed', `the run must terminate after the debug budget, got status=${failing.status}`);
  assert.ok(failing.failure, 'a terminated run must record its failure');
  assert.match(String(failing.failure.reason || JSON.stringify(failing.failure)), /DEBUG|EXHAUST|ATTEMPT/i, 'termination must name the exhausted debug budget');
  if (budget !== null) {
    assert.equal(failures, budget + 1, `expected ${budget + 1} failed attempts for maxDebugAttempts=${budget}, got ${failures}`);
  }
  assert.equal(eventsOf(failing).length, failures, 'every failed stage outcome must be recorded in the trace');

  // Boundary: unknown runs are rejected and do not disturb a finished run.
  await expectReject(() => step('run-does-not-exist', { success: true }), assert, 'unknown runId must be rejected');
  await expectReject(() => check('run-does-not-exist', []), assert, 'output check for unknown runId must be rejected');
  assert.equal(eventsOf(await get(runId)).length, 6, 'an unknown run must not mutate the completed run trace');
  assert.equal((await get(runId)).status, 'completed');
}

/** Fresh real DSH profile: the plugin must contribute model-visible protocol
 *  context AND its state machine must actually decide the next tool-visible
 *  action inside a real Agent turn (plan -> task -> debug -> check -> advance). */
export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'orchestration');
  assert.equal(typeof runTask, 'function', 'runTask is required for the integration phase');

  const svc = getService(ctx);
  assert.ok(svc, 'integration profile must expose the real orchestrator service');

  // Phase 1 - protocol context actually reaches the model request.
  const assembled = await ctx.systemPrompt.assemble({});
  const sections = Array.isArray(assembled && assembled.sections) ? assembled.sections : [];
  const section = sections.find(
    (s) => /biomaster|orchestrat/i.test(String(s && s.name)) || /biomaster|orchestrat/i.test(String((s && s.text) || '')),
  );
  assert.ok(section, 'plugin must register the orchestration protocol as a system prompt section');
  const needle = distinctToken(section.text);
  assert.ok(needle.length >= 8, 'protocol section must carry identifiable prose');

  const contextTurn = await runTask({
    prompt: 'State the multi-step orchestration protocol you are following for analysis workflows.',
    responses: ['I follow the registered orchestration protocol for multi-step analysis.'],
  });
  const contextRequests = Array.isArray(contextTurn.requests) ? contextTurn.requests : [];
  assert.ok(contextRequests.length >= 1, 'a real model request must be captured');
  assert.ok(
    requestText(contextRequests[0]).includes(needle),
    `first model request must contain the plugin protocol section (searched "${needle}")`,
  );
  const contextEvents = Array.isArray(contextTurn.events) ? contextTurn.events : [];
  const userMessages = contextEvents.filter((e) => e && e.type === 'user/message');
  const assistantMessages = contextEvents.filter((e) => e && e.type === 'assistant/message');
  assert.ok(userMessages.length >= 1, 'the user prompt must be persisted as a user/message event');
  assert.ok(assistantMessages.length >= 1, 'the model reply must be persisted as an assistant/message event');
  assert.match(
    assistantMessages.map((e) => textOf(e.data && (e.data.message ? e.data.message.content : e.data.content))).join('\n'),
    /registered orchestration protocol/,
    'assistant/message must carry the deterministic reply',
  );

  // Phase 2 - the state machine drives the model/tool loop of a real turn.
  const plan = {
    goal: 'Preprocess Hi-C reads into sorted pairs',
    steps: [
      { id: 'align', description: 'Align reads to the reference genome with bwa-mem', tools: ['bwa'], inputs: ['reads.fastq'], expectedOutputs: ['aligned.bam'] },
      { id: 'pairs', description: 'Parse and sort valid Hi-C pairs', tools: ['pairsam'], inputs: ['aligned.bam'], expectedOutputs: ['pairs.bam'] },
    ],
  };
  const responses = [
    { tool: TOOL_NAME, arguments: { plan } },
    { tool: TOOL_NAME, arguments: { outcome: { success: true } } },
    { tool: TOOL_NAME, arguments: { outcome: { success: true } } },
    { tool: TOOL_NAME, arguments: { outcome: { success: true, checkOk: true }, observed: [{ path: 'aligned.bam', size: 0 }] } },
    { tool: TOOL_NAME, arguments: { outcome: { success: true } } },
    { tool: TOOL_NAME, arguments: { outcome: { success: true, checkOk: true }, observed: [{ path: 'aligned.bam', size: 64 }] } },
    { tool: TOOL_NAME, arguments: { plan: { goal: '', steps: [] } } },
    'Orchestration trace accepted: advanced to the next planned step.',
  ];

  let captured = null;
  const turn = await runTask({
    prompt: 'Run the BioMaster plan for this Hi-C preprocessing goal: align reads, then parse pairs.',
    responses,
    before(agent) {
      const defs = ctx.tools.definitions(agent) || [];
      const def = defs.find((d) => d && d.name === TOOL_NAME);
      const visible = defs.map((d) => d && d.name).filter(Boolean);
      assert.ok(def, `plugin must register model-visible tool ${TOOL_NAME}; visible tools: ${visible.join(', ')}`);
      const schema = JSON.stringify(def.parameters || {});
      assert.match(schema, /plan/, `${TOOL_NAME} must accept a plan argument, schema=${schema}`);
      assert.match(schema, /outcome/, `${TOOL_NAME} must accept an outcome argument, schema=${schema}`);
      const alreadyRunning = listRuns(svc);
      assert.ok(
        alreadyRunning === null || alreadyRunning.length === 0,
        `the fresh integration profile must start without runs, got ${alreadyRunning && alreadyRunning.length}`,
      );
    },
    after(agent, { requests, events }) {
      captured = { requests, events, runs: listRuns(svc) };
    },
  });

  const requests = Array.isArray((captured && captured.requests) || turn.requests) ? (captured || turn).requests : [];
  const events = Array.isArray((captured && captured.events) || turn.events) ? (captured || turn).events : [];
  assert.ok(requests.length >= 8, `six accepted calls plus the rejected plan must each drive a model request, got ${requests.length}`);
  assert.ok(captured && Array.isArray(captured.runs), 'the service must expose a readable run list after the turn');

  const runs = captured.runs;
  assert.equal(runs.length, 1, `the rejected plan must not create a run; expected exactly 1 run, got ${runs.length}`);
  const run = runs[0];
  const runId = runIdOf(run);
  assert.ok(typeof runId === 'string' && runId.length > 0, 'the tool-started run must expose an id');

  assert.equal(stepsOf(run).length, 2, 'the plan supplied by the model must be validated into two steps');
  assert.deepEqual(stepsOf(run).map((s) => s.id), ['align', 'pairs'], 'normalized step ids must follow the model plan');
  assert.equal(run.status, 'running', `run must still be open on step 2, got ${run.status}`);
  assert.equal(run.stepIndex, 1, `advance must move to step 2, got stepIndex=${run.stepIndex}`);
  assert.equal(run.phase, 'task', `step 2 must start in the Task phase, got ${run.phase}`);
  assert.equal(run.debugAttempts, 0, 'the retry counter must reset when a new step starts');

  const actions = eventsOf(run).map((e) => String((e && (e.action ?? e.decision)) || ''));
  assert.deepEqual(
    actions,
    ['debug', 'check', 'debug', 'check', 'advance'],
    `the closed loop must follow task->debug->check, retry after the failed check, then advance; got ${JSON.stringify(actions)}`,
  );

  // The model must have seen the run id produced by plan validation...
  assert.match(requestText(requests[1]), new RegExp(escapeRe(runId)), 'the model must receive the run id created during plan validation');
  // ...the failed Check must return a repair instruction with concrete problems...
  assert.match(
    requestText(requests[4]),
    /EMPTY_OUTPUT|MISSING_OUTPUT|problems/i,
    'a failed Check must feed output problems back to the model',
  );
  // ...and the advance decision must surface the next planned step.
  const lastRequest = requestText(requests[requests.length - 1]);
  assert.match(lastRequest, /advance/i, 'the advance decision must be visible in the following model request');
  assert.match(lastRequest, /pairs/, 'the advance decision must expose the next planned step id');

  const toolEvents = events.filter((e) => e && /tool/i.test(String(e.type || '')));
  assert.ok(toolEvents.length >= 7, `every orchestration call must be persisted as a tool event, got ${toolEvents.length}`);
  const assistantAfter = events.filter((e) => e && e.type === 'assistant/message');
  assert.match(
    assistantAfter.map((e) => textOf(e.data && (e.data.message ? e.data.message.content : e.data.content))).join('\n'),
    /Orchestration trace accepted/,
    'the native agent loop must persist the final assistant reply',
  );
}