// Independent behavioural acceptance for the LabOS-style orchestration Entry.
// It deliberately does not import the plugin's self-test or source directory:
// runtimeCheck uses the real installed service via ctx.reflect.get, and
// integrationCheck uses a real DSH Agent turn through runTask.
//
// Declared scope: a deterministic orchestration EXTENSION (service + prompt
// section), not an AgentFactory replacement. The checks below therefore verify
// the six declared mechanisms (planner, developer queue, critic, Tool Ocean,
// bounded loop/repeat detection, prompt state) without claiming that the loop
// itself dispatches model or tool calls.

function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (!block || typeof block !== 'object') return '';
        return block.type === 'text' && typeof block.text === 'string' ? block.text : '';
      })
      .filter((text) => text.length > 0)
      .join('\n');
  }
  if (content && typeof content === 'object' && content.type === 'text' && typeof content.text === 'string') {
    return content.text;
  }
  return '';
}

function messagesText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : [];
  return messages.map((message) => contentText(message && message.content)).filter(Boolean).join('\n');
}

function systemMessagesText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : [];
  return messages
    .filter((message) => message && message.role === 'system')
    .map((message) => contentText(message.content))
    .filter(Boolean)
    .join('\n');
}

function findStateSection(assembled) {
  const sections = Array.isArray(assembled && assembled.sections) ? assembled.sections : [];
  const matching = sections.filter((section) => section && section.name === 'labos-orchestrator.state');
  return {matching, section: matching[0]};
}

const RUNTIME_MODULES = [
  {kind: 'candidate-molecule', id: 'mol-r', items: ['CEACAM6']},
  {kind: 'reagent', id: 'rgt-r', items: ['NK cells']},
  {kind: 'procedure', id: 'proc-r', items: ['co-culture']},
  {kind: 'materials', id: 'mat-r', items: ['96-well plate']},
  {kind: 'instrument-setting', id: 'inst-r', items: ['37C']},
  {kind: 'qc-checkpoint', id: 'qc-r', items: ['viability >= 0.8']},
];

const CHECKPOINTS = [{id: 'viab', metric: 'viability', comparator: '>=', threshold: 0.8}];

export async function runtimeCheck(ctx, assert, {role}) {
  assert.equal(role, 'orchestration', 'this Entry must be exercised under the orchestration role');
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires the real installed DSH context');

  // ---- Real installed service (not a constructed stub) -------------------
  const svc = ctx.reflect.get('labos-orchestrator.service');
  assert.ok(svc && typeof svc === 'object', 'the installed plugin must publish labos-orchestrator.service');
  for (const method of ['plan', 'getPlan', 'getQueue', 'evaluate', 'admitTool', 'getOcean', 'run', 'getLastLoop', 'detectRepeatedCalls']) {
    assert.equal(typeof svc[method], 'function', 'orchestrator service must expose ' + method + '()');
  }

  // ---- Manager/Planner: six structured module kinds ----------------------
  const plan = svc.plan('runtime NK screen', RUNTIME_MODULES);
  assert.equal(plan.objective, 'runtime NK screen');
  assert.deepEqual(plan.order, ['mol-r', 'rgt-r', 'proc-r', 'mat-r', 'inst-r', 'qc-r']);
  assert.deepEqual(plan.byKind['candidate-molecule'], ['mol-r']);
  assert.deepEqual(plan.byKind.reagent, ['rgt-r']);
  assert.deepEqual(plan.byKind.procedure, ['proc-r']);
  assert.deepEqual(plan.byKind.materials, ['mat-r']);
  assert.deepEqual(plan.byKind['instrument-setting'], ['inst-r']);
  assert.deepEqual(plan.byKind['qc-checkpoint'], ['qc-r']);
  assert.deepEqual(plan.qcCheckpoints, ['qc-r']);
  assert.deepEqual(plan.modules[0].items, ['CEACAM6'], 'planner must preserve module items');

  // Defaults and validation, including state atomicity on rejected plans.
  const defaults = svc.plan('default module ids', [{kind: 'reagent'}, {kind: 'qc-checkpoint'}]);
  assert.equal(defaults.modules[0].id, 'reagent-0');
  assert.equal(defaults.modules[0].title, 'reagent-0');
  assert.deepEqual(defaults.modules[0].items, []);
  assert.equal(defaults.modules[1].id, 'qc-checkpoint-1');
  assert.deepEqual(defaults.qcCheckpoints, ['qc-checkpoint-1']);

  svc.plan('runtime NK screen', RUNTIME_MODULES);
  assert.throws(() => svc.plan('', RUNTIME_MODULES), TypeError, 'empty objective must be rejected');
  assert.throws(() => svc.plan('x', []), TypeError, 'empty module list must be rejected');
  assert.throws(() => svc.plan('x', [{kind: 'bogus'}]), RangeError, 'unknown module kind must be rejected');
  assert.throws(
    () => svc.plan('x', [{kind: 'reagent', id: 'dup'}, {kind: 'procedure', id: 'dup'}]),
    RangeError,
    'duplicate module ids must be rejected',
  );
  assert.throws(() => svc.plan('x', [{kind: 'reagent', items: [1]}]), TypeError, 'non-string items must be rejected');
  assert.equal(svc.getPlan().objective, 'runtime NK screen', 'a rejected plan must not replace the committed plan');

  // ---- Developer: ordered executable queue, QC gates excluded -----------
  const queue = svc.getQueue();
  assert.equal(queue.total, 5);
  assert.deepEqual(queue.steps.map((step) => step.moduleId), ['mol-r', 'rgt-r', 'proc-r', 'mat-r', 'inst-r']);
  assert.deepEqual(queue.steps.map((step) => step.stepId), ['step:mol-r', 'step:rgt-r', 'step:proc-r', 'step:mat-r', 'step:inst-r']);
  assert.ok(queue.steps.every((step) => step.kind !== 'qc-checkpoint'), 'QC checkpoints must not be executable steps');
  assert.ok(queue.steps.every((step) => step.status === 'pending'));

  // ---- Critic: every comparator at and beyond its boundary --------------
  const comparatorEdges = [
    {comparator: '>=', threshold: 0.8, pass: 0.8, fail: 0.799},
    {comparator: '<=', threshold: 1, pass: 1, fail: 1.0001},
    {comparator: '>', threshold: 10, pass: 10.0001, fail: 10},
    {comparator: '<', threshold: 5, pass: 4.9999, fail: 5},
    {comparator: '==', threshold: 3, pass: 3, fail: 3.0001},
    {comparator: '!=', threshold: 3, pass: 4, fail: 3},
  ];
  for (const edge of comparatorEdges) {
    const pass = svc.evaluate([{id: 'cp', metric: 'm', comparator: edge.comparator, threshold: edge.threshold}], {m: edge.pass});
    assert.equal(pass.passed, true, edge.comparator + ' must accept its boundary/pass value');
    assert.equal(pass.decision, 'accept');
    assert.deepEqual(pass.requiredFailures, []);
    assert.equal(pass.outcomes[0].passed, true);
    assert.equal(pass.outcomes[0].value, edge.pass);
    assert.equal(pass.outcomes[0].reason, 'ok');

    const fail = svc.evaluate([{id: 'cp', metric: 'm', comparator: edge.comparator, threshold: edge.threshold}], {m: edge.fail});
    assert.equal(fail.passed, false, edge.comparator + ' must reject the first failing value');
    assert.equal(fail.decision, 'refine');
    assert.deepEqual(fail.requiredFailures, ['cp']);
    assert.equal(fail.outcomes[0].passed, false);
  }

  const missing = svc.evaluate([{id: 'miss', metric: 'absent', comparator: '>=', threshold: 1}], {});
  assert.equal(missing.decision, 'refine');
  assert.deepEqual(missing.requiredFailures, ['miss']);
  assert.equal(missing.outcomes[0].value, null);
  assert.match(missing.outcomes[0].reason, /missing or non-numeric/);

  const nan = svc.evaluate([{id: 'nan', metric: 'm', comparator: '>=', threshold: 1}], {m: Number.NaN});
  assert.equal(nan.decision, 'refine', 'NaN must not silently satisfy a checkpoint');

  const optional = svc.evaluate([{id: 'opt', metric: 'm', comparator: '>=', threshold: 1, required: false}], {m: 0});
  assert.equal(optional.passed, true);
  assert.equal(optional.decision, 'accept');
  assert.deepEqual(optional.requiredFailures, []);
  assert.equal(optional.outcomes[0].passed, false);
  assert.equal(optional.outcomes[0].required, false);

  assert.throws(() => svc.evaluate([{id: 'bad', metric: 'm', comparator: '~', threshold: 1}], {}), RangeError);
  assert.throws(() => svc.evaluate([{id: 'bad', metric: 'm', threshold: '1'}], {}), TypeError);
  assert.throws(() => svc.evaluate([{id: 'bad', metric: 'm', threshold: Number.NaN}], {}), TypeError);
  assert.throws(() => svc.evaluate('not-an-array', {}), TypeError);

  // ---- Tool Creation: shared Tool Ocean admission and dedup -------------
  const initialOcean = svc.getOcean().tools.length;
  const tag = 'rt-' + Date.now().toString(36);
  const toolName = 'enrich-' + tag;
  const admitted = svc.admitTool({
    name: toolName,
    capability: 'pathway enrichment',
    inputs: ['genes'],
    outputs: ['terms'],
  });
  assert.equal(admitted.admitted, true);
  assert.equal(admitted.reason, 'ok');
  assert.equal(admitted.entry.status, 'admitted');
  assert.deepEqual(admitted.entry.inputs, ['genes']);
  assert.deepEqual(admitted.entry.outputs, ['terms']);
  assert.equal(admitted.ocean.tools.length, initialOcean + 1);
  assert.equal(svc.getOcean().tools.length, initialOcean + 1, 'admission must persist in the shared ocean');

  const duplicate = svc.admitTool({
    name: toolName,
    capability: 'duplicate capability',
    inputs: ['different'],
    outputs: ['different'],
  });
  assert.equal(duplicate.admitted, false);
  assert.match(duplicate.reason, /already exists/);
  assert.equal(svc.getOcean().tools.length, initialOcean + 1, 'duplicate admission must not mutate the ocean');
  assert.equal(duplicate.ocean.tools.length, initialOcean + 1);

  assert.throws(() => svc.admitTool({name: 'blank', capability: '   ', inputs: ['x'], outputs: ['y']}), TypeError);
  assert.throws(() => svc.admitTool({name: 'no-in', capability: 'c', inputs: [], outputs: ['y']}), TypeError);
  assert.throws(() => svc.admitTool({name: 'no-out', capability: 'c', inputs: ['x'], outputs: []}), TypeError);
  assert.throws(() => svc.admitTool({name: 'bad-in', capability: 'c', inputs: [1], outputs: ['y']}), TypeError);
  assert.equal(svc.getOcean().tools.length, initialOcean + 1, 'rejected tools must not mutate the ocean');

  // ---- Bounded orchestration loop and stop conditions -------------------
  const loopPlan = svc.plan('loop screen', RUNTIME_MODULES);
  assert.equal(svc.getQueue().total, 5, 'loop plan must expose the five executable steps');

  const failAtLimit = svc.run({plan: loopPlan, checkpoints: CHECKPOINTS, rounds: [{results: {viability: 0.2}}], maxRounds: 1});
  assert.equal(failAtLimit.decision, 'refine');
  assert.equal(failAtLimit.roundsUsed, 1);
  assert.equal(failAtLimit.maxRounds, 1);
  assert.equal(failAtLimit.stoppedReason, 'max-rounds-reached');
  assert.equal(failAtLimit.history.length, 1);
  assert.equal(failAtLimit.history[0].round, 0);
  assert.equal(failAtLimit.finalResults.viability, 0.2);
  assert.equal(failAtLimit.finalEvaluation.decision, 'refine');
  assert.equal(failAtLimit.finalEvaluation.outcomes[0].value, 0.2);

  const passEarly = svc.run({
    plan: loopPlan,
    checkpoints: CHECKPOINTS,
    rounds: [{results: {viability: 0.9}}, {results: {viability: 0.99}}],
    maxRounds: 3,
  });
  assert.equal(passEarly.decision, 'accept');
  assert.equal(passEarly.roundsUsed, 1, 'accept must stop the loop before later rounds');
  assert.equal(passEarly.stoppedReason, 'checkpoints-satisfied');
  assert.equal(passEarly.history.length, 1);
  assert.equal(passEarly.finalResults.viability, 0.9, 'later rounds must not be applied after an accept');

  const exhaustedRounds = svc.run({plan: loopPlan, checkpoints: CHECKPOINTS, rounds: [], maxRounds: 2});
  assert.equal(exhaustedRounds.decision, 'refine');
  assert.equal(exhaustedRounds.roundsUsed, 0);
  assert.equal(exhaustedRounds.stoppedReason, 'no-more-rounds');
  assert.equal(exhaustedRounds.history.length, 0);
  assert.equal(exhaustedRounds.finalEvaluation, null);

  // Developer execution: executor is called once per pending step in queue
  // order, and its returned metrics are written back for the critic.
  const execPlan = svc.plan('executor screen', [
    {kind: 'reagent', id: 'a'},
    {kind: 'procedure', id: 'b'},
    {kind: 'qc-checkpoint', id: 'qc'},
  ]);
  const execCalls = [];
  const execLoop = svc.run({
    plan: execPlan,
    checkpoints: [{id: 'produced', metric: 'produced', comparator: '>=', threshold: 2}],
    rounds: [{}],
    maxRounds: 2,
    executor(step, results) {
      const prior = typeof results.produced === 'number' ? results.produced : 0;
      execCalls.push({stepId: step.stepId, kind: step.kind, prior});
      return {produced: prior + 1};
    },
  });
  assert.deepEqual(execCalls.map((call) => call.stepId), ['step:a', 'step:b'], 'executor must run in module order');
  assert.deepEqual(execCalls.map((call) => call.kind), ['reagent', 'procedure']);
  assert.deepEqual(execCalls.map((call) => call.prior), [0, 1], 'executor results must be visible to the next step');
  assert.equal(execLoop.decision, 'accept');
  assert.equal(execLoop.roundsUsed, 1);
  assert.equal(execLoop.finalResults.produced, 2, 'executor output must be merged into the critic input');
  assert.equal(execLoop.stoppedReason, 'checkpoints-satisfied');

  assert.throws(() => svc.run({plan: loopPlan, checkpoints: [], rounds: [], maxRounds: 0}), RangeError);
  assert.throws(() => svc.run({plan: loopPlan, checkpoints: [], rounds: [], maxRounds: 13}), RangeError);
  assert.throws(() => svc.run({plan: loopPlan, checkpoints: [], rounds: [], maxRounds: 2.5}), RangeError);
  assert.throws(() => svc.run({plan: loopPlan, checkpoints: [], rounds: [], maxRounds: 2, executor: 'nope'}), TypeError);
  const maxTwelve = svc.run({plan: loopPlan, checkpoints: [], rounds: [], maxRounds: 12});
  assert.equal(maxTwelve.maxRounds, 12, 'the documented upper max-rounds boundary must be accepted');

  // ---- Repeated-failure / repeated-call detection -----------------------
  const repeatedCall = {tool: 'lookup', arguments: {gene: 'CEACAM6'}};
  const repeated = svc.detectRepeatedCalls(
    [repeatedCall, repeatedCall, repeatedCall, {tool: 'other', arguments: {}}],
    3,
  );
  assert.equal(repeated.hasRepeats, true);
  assert.equal(repeated.repeated.length, 1);
  assert.equal(repeated.repeated[0].count, 3);
  assert.match(repeated.repeated[0].key, /CEACAM6/);

  const belowThreshold = svc.detectRepeatedCalls([repeatedCall, repeatedCall], 3);
  assert.equal(belowThreshold.hasRepeats, false);
  const atTwo = svc.detectRepeatedCalls([repeatedCall, repeatedCall], 2);
  assert.equal(atTwo.hasRepeats, true);
  assert.throws(() => svc.detectRepeatedCalls([], 1), RangeError);
  assert.throws(() => svc.detectRepeatedCalls('not-an-array', 2), TypeError);

  // ---- Prompt section materializes current service state ----------------
  const promptPlan = svc.plan('prompt state goal', [
    {kind: 'reagent', id: 'p-rgt'},
    {kind: 'qc-checkpoint', id: 'p-qc'},
    {kind: 'procedure', id: 'p-proc'},
  ]);
  const promptTool = svc.admitTool({
    name: 'prompt-tool-' + tag,
    capability: 'prompt state probe',
    inputs: ['x'],
    outputs: ['y'],
  });
  assert.equal(promptTool.admitted, true);
  const promptLoop = svc.run({
    plan: promptPlan,
    checkpoints: [{id: 'p-check', metric: 'viability', comparator: '>=', threshold: 0.8}],
    rounds: [{results: {viability: 0.5}}],
    maxRounds: 2,
  });
  assert.equal(promptLoop.decision, 'refine');
  assert.equal(promptLoop.stoppedReason, 'no-more-rounds');
  const oceanCount = svc.getOcean().tools.length;

  const assembled = await ctx.systemPrompt.assemble({});
  const firstState = findStateSection(assembled);
  assert.equal(firstState.matching.length, 1, 'exactly one uniquely prefixed orchestrator state section must be registered');
  assert.ok(firstState.section, 'prompt assembly must include labos-orchestrator.state');
  const stateText = firstState.section.text;
  assert.ok(stateText.includes('objective: prompt state goal'));
  assert.ok(stateText.includes('modules: p-rgt, p-qc, p-proc'));
  assert.ok(stateText.includes('qc checkpoints: p-qc'));
  assert.ok(stateText.includes('tool ocean size: ' + oceanCount));
  assert.ok(stateText.includes('last loop decision: refine after 1 round(s) (no-more-rounds)'));

  svc.plan('second prompt goal', [{kind: 'materials', id: 's-mat'}]);
  const assembledAgain = await ctx.systemPrompt.assemble({});
  const secondState = findStateSection(assembledAgain);
  assert.equal(secondState.matching.length, 1);
  assert.ok(secondState.section, 'the state section must survive a plan update');
  const secondText = secondState.section.text;
  assert.ok(secondText.includes('objective: second prompt goal'));
  assert.ok(!secondText.includes('objective: prompt state goal'));
  assert.ok(secondText.includes('modules: s-mat'));
  assert.ok(!secondText.includes('p-rgt'));
  assert.ok(secondText.includes('qc checkpoints: (none)'));
  assert.ok(secondText.includes('last loop decision: refine after 1 round(s) (no-more-rounds)'));
  assert.notEqual(stateText, secondText, 'prompt state must be recomputed from current service state');
}

export async function integrationCheck(ctx, assert, {role, runTask}) {
  assert.equal(role, 'orchestration', 'this Entry must be exercised under the orchestration role');
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the real host runTask helper');
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck requires the real installed DSH context');

  const svc = ctx.reflect.get('labos-orchestrator.service');
  assert.ok(svc && typeof svc === 'object', 'the installed plugin must publish labos-orchestrator.service');
  assert.equal(typeof svc.plan, 'function');
  assert.equal(typeof svc.run, 'function');
  assert.equal(typeof svc.admitTool, 'function');

  const tag = 'it-' + Date.now().toString(36);
  const goal1 = 'integration refine goal ' + tag;
  const goal2 = 'integration accept goal ' + tag;
  const modules1 = [
    {kind: 'reagent', id: 'i-rgt'},
    {kind: 'procedure', id: 'i-proc'},
    {kind: 'qc-checkpoint', id: 'i-qc'},
  ];
  const modules2 = [
    {kind: 'candidate-molecule', id: 'i-mol'},
    {kind: 'qc-checkpoint', id: 'i-qc2'},
  ];
  const checkpoints = [{id: 'viab', metric: 'viability', comparator: '>=', threshold: 0.8}];

  let agent1;
  let admitted1;
  let loop1;
  const refineTurn = await runTask({
    prompt: 'Report the current LabOS orchestration state for the refine case.',
    responses: ['refine state acknowledged'],
    before(agent) {
      agent1 = agent;
      svc.plan(goal1, modules1);
      admitted1 = svc.admitTool({
        name: 'integration-tool-a-' + tag,
        capability: 'integration admission A',
        inputs: ['sample'],
        outputs: ['score'],
      });
      loop1 = svc.run({
        plan: svc.getPlan(),
        checkpoints,
        rounds: [{results: {viability: 0.6}}],
        maxRounds: 2,
      });
    },
  });

  assert.ok(agent1 && agent1.session && typeof agent1.session.id === 'string', 'runTask must supply a real Agent with a real session');
  assert.equal(admitted1 && admitted1.admitted, true, 'the real Tool Ocean must admit the first candidate');
  assert.equal(loop1 && loop1.decision, 'refine');
  assert.equal(loop1 && loop1.stoppedReason, 'no-more-rounds');
  assert.equal(svc.getPlan().objective, goal1, 'the host turn must see the planner state set from outside');
  assert.equal(svc.getLastLoop(), loop1, 'the service must retain the real loop result across the turn');
  const oceanCount1 = svc.getOcean().tools.length;
  assert.ok(svc.getOcean().tools.some((tool) => tool.name === 'integration-tool-a-' + tag));

  const assembled1 = await ctx.systemPrompt.assemble({});
  const state1 = findStateSection(assembled1);
  assert.equal(state1.matching.length, 1, 'the orchestrator state section must be singly registered');
  assert.ok(state1.section, 'the orchestrator state section must be assembled for the real host');
  const expected1 = state1.section.text;
  assert.ok(expected1.includes('objective: ' + goal1));
  assert.ok(expected1.includes('tool ocean size: ' + oceanCount1));
  assert.ok(expected1.includes('last loop decision: refine after 1 round(s) (no-more-rounds)'));
  assert.ok(!expected1.includes('last loop decision: accept'));

  assert.equal(refineTurn.requests.length, 1, 'a single deterministic text response must complete one model request');
  const request1 = refineTurn.requests[0];
  assert.ok(Array.isArray(request1.messages) && request1.messages.length > 0);
  const request1Text = messagesText(request1);
  assert.ok(request1Text.includes(expected1), 'the real model request must carry the assembled orchestrator state');
  assert.ok(systemMessagesText(request1).includes(expected1), 'the orchestrator section must materialize in the system prompt');
  assert.ok(request1Text.includes('Report the current LabOS orchestration state for the refine case.'));
  assert.ok(refineTurn.events.some((event) => event && event.type === 'assistant/message'), 'the real turn must record the assistant response');

  let agent2;
  let admitted2;
  let loop2;
  const acceptTurn = await runTask({
    prompt: 'Report the current LabOS orchestration state for the accept case.',
    responses: ['accept state acknowledged'],
    before(agent) {
      agent2 = agent;
      svc.plan(goal2, modules2);
      admitted2 = svc.admitTool({
        name: 'integration-tool-b-' + tag,
        capability: 'integration admission B',
        inputs: ['sample'],
        outputs: ['decision'],
      });
      loop2 = svc.run({
        plan: svc.getPlan(),
        checkpoints,
        rounds: [{results: {viability: 0.9}}, {results: {viability: 0.99}}],
        maxRounds: 3,
      });
    },
  });

  assert.ok(agent2 && agent2.session && typeof agent2.session.id === 'string', 'runTask must supply a real Agent on the second turn');
  assert.equal(admitted2 && admitted2.admitted, true, 'the real Tool Ocean must admit the second candidate');
  assert.equal(loop2 && loop2.decision, 'accept');
  assert.equal(loop2 && loop2.roundsUsed, 1);
  assert.equal(loop2 && loop2.stoppedReason, 'checkpoints-satisfied');
  assert.equal(svc.getPlan().objective, goal2);
  assert.equal(svc.getLastLoop(), loop2);
  const oceanCount2 = svc.getOcean().tools.length;
  assert.equal(oceanCount2, oceanCount1 + 1, 'the second admission must grow the shared Tool Ocean by exactly one');
  assert.ok(svc.getOcean().tools.some((tool) => tool.name === 'integration-tool-b-' + tag));

  const assembled2 = await ctx.systemPrompt.assemble({});
  const state2 = findStateSection(assembled2);
  assert.equal(state2.matching.length, 1);
  assert.ok(state2.section, 'the orchestrator state section must remain assembled on the second turn');
  const expected2 = state2.section.text;
  assert.ok(expected2.includes('objective: ' + goal2));
  assert.ok(expected2.includes('tool ocean size: ' + oceanCount2));
  assert.ok(expected2.includes('last loop decision: accept after 1 round(s) (checkpoints-satisfied)'));
  assert.ok(!expected2.includes('last loop decision: refine'));
  assert.notEqual(expected1, expected2, 'different real service states must produce different model-visible state');

  assert.equal(acceptTurn.requests.length, 1, 'a single deterministic text response must complete the second model request');
  const request2 = acceptTurn.requests[0];
  const request2Text = messagesText(request2);
  assert.ok(request2Text.includes(expected2), 'the second model request must carry the updated orchestrator state');
  assert.ok(systemMessagesText(request2).includes(expected2), 'the updated state must materialize in the system prompt');
  assert.ok(!request2Text.includes('objective: ' + goal1), 'the second request must not carry the previous objective');
  assert.ok(!request2Text.includes('last loop decision: refine'), 'the second request must not carry the previous refine decision');
  assert.ok(acceptTurn.events.some((event) => event && event.type === 'assistant/message'), 'the second real turn must record the assistant response');
}