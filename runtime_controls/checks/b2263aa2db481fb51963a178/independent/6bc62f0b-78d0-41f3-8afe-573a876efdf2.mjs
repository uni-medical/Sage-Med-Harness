/**
 * Independent admission acceptance for the PharmAgent round-orchestrator Entry
 * (role: orchestration).
 *
 * Paper basis: arXiv:2610.05431v1 - round-based, constraint-aware molecular
 * optimization with a frozen LLM. State St = (incumbent, active constraints,
 * multipliers, rho, archive, Reviewer feedback) (Eq. 2); Lagrangian objective
 * (Eq. 3); strict incumbent replacement under one active set/multipliers/rho
 * (Eq. 4); multiplier + penalty update from the retained state (Eq. 5);
 * fixed round boundaries [0,20) / [20,60) / [60,inf) for constraint
 * activation; <=5 candidate requests, one repair request, <=1000-entry FIFO
 * transition archive with eligibility-before-similarity retrieval (k=5,
 * ascending L2 distance); bounded recovery anchors.
 *
 * These checks only use the *installed* plugin through the real host services
 * (ctx.reflect, ctx.systemPrompt, ctx.tools, runTask). They do not import the
 * Entry source, do not read the inventory, and never issue external model
 * requests: every model response is host-scripted.
 *
 * Declared scope (recorded, not silently weakened): the Entry declares a
 * host-driven orchestration *extension* service ("does not replace the native
 * AgentFactory ... does not call models itself"). Acceptance therefore proves
 * (a) every declared core mechanism really executes with observable state
 * transitions when the host drives the controller, and (b) the controller's
 * own decisions reach DSH execution - its registered runtime context is
 * model-visible in a real turn, and the real shell call/answer of that turn
 * are bound to the controller's decisions. It does not claim the plugin
 * replaces ReAct or drives model requests itself.
 */

const SERVICE = 'pharmagentRoundOrchestrator';
const CONTEXT_NAME = 'pharmagent-round-orchestrator/state';

/* ------------------------------------------------------------------ */
/* host-visible text helpers (line/block targeted, never whole objects) */
/* ------------------------------------------------------------------ */

function blockText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (typeof block.text === 'string') parts.push(block.text);
    if (block.type !== 'text' && block.content !== undefined) parts.push(blockText(block.content));
  }
  return parts.join('\n');
}

function requestText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  return messages.map((message) => blockText(message?.content)).join('\n');
}

function toolResultText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  const parts = [];
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    if (message.role === 'tool') parts.push(blockText(message.content));
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (!block || typeof block !== 'object') continue;
      if (typeof block.type === 'string' && /tool[-_](result|response)/i.test(block.type)) {
        parts.push(blockText(block.content ?? block.text));
      }
    }
  }
  return parts.join('\n');
}

/* ------------------------------ helpers ------------------------------ */

function requireService(ctx, assert) {
  const service = ctx.reflect.get(SERVICE);
  assert.ok(
    service && typeof service.runSearchLoop === 'function',
    `installed plugin service "${SERVICE}" must be reachable via ctx.reflect.get and expose runSearchLoop`,
  );
  return service;
}

function molecule(id, features, targetScore, violations = {}) {
  const values = Object.values(violations);
  return {
    id,
    features,
    targetScore,
    violations,
    totalViolation: values.reduce((sum, value) => sum + value, 0),
    feasible: values.every((value) => value <= 0),
  };
}

function scriptedDeps(script) {
  const calls = [];
  let index = 0;
  const deps = {
    async generate(args) {
      calls.push({
        kind: 'generate',
        round: args.round,
        repair: args.repair === true,
        activeSet: [...(args.activeSet ?? [])],
        anchors: (args.anchors ?? []).map((anchor) => anchor && anchor.id),
        experiences: (args.experiences ?? []).map((entry) => entry && entry.sourceFeatures),
        feedback: args.feedback ?? null,
        incumbent: args.incumbent && args.incumbent.id,
      });
      const step = script[index];
      index += 1;
      return ((step && step.proposals) || []).map((proposal) => ({ ...proposal }));
    },
    async evaluate(list) {
      calls.push({ kind: 'evaluate', ids: list.map((item) => item.id) });
      return list.map((item) => ({ ...item }));
    },
    async review(args) {
      calls.push({
        kind: 'review',
        round: args.round,
        accepted: args.accepted && args.accepted.id,
        activeSet: [...(args.activeSet ?? [])],
        multipliers: { ...(args.multipliers ?? {}) },
      });
      return { priority: 'expand-candidate-space' };
    },
    isValid(candidate) {
      return Boolean(candidate) && candidate.valid !== false;
    },
    isNovel(candidate, seen) {
      return Boolean(candidate) && !seen.has(candidate.id);
    },
  };
  return { deps, calls };
}

function mainGenerates(calls) {
  return calls.filter((call) => call.kind === 'generate' && call.repair !== true);
}

function repairGenerates(calls) {
  return calls.filter((call) => call.kind === 'generate' && call.repair === true);
}

function makeConfig(overrides = {}) {
  return {
    budget: 20,
    maxRounds: 4,
    maxCandidatesPerRequest: 5,
    schedule: {
      phase1End: 1,
      phase2End: 2,
      phase1: [],
      phase2: ['mw'],
      phase3: ['mw', 'logp'],
    },
    rho0: 1,
    gamma: 1.5,
    rhoMax: 100,
    retrievalK: 2,
    archiveCapacity: 10,
    stagnationTrigger: 99,
    maxAnchors: 2,
    ...overrides,
  };
}

/* --------------------------- runtime checks --------------------------- */

export async function runtimeCheck(ctx, assert, meta = {}) {
  const service = requireService(ctx, assert);
  if (meta.role !== undefined) {
    assert.equal(meta.role, 'orchestration', 'Entry must run in the declared orchestration role');
  }

  const done = [];

  /* ------------------------------------------------------------------ */
  /* 1. Curriculum activation boundaries on the paper schedule (20/60).  */
  /*    Empty rounds must skip dual updates, cost no budget, and request  */
  /*    exactly one repair each.                                          */
  /* ------------------------------------------------------------------ */
  {
    const { deps, calls } = scriptedDeps([]);
    const config = makeConfig({
      budget: 5,
      maxRounds: 61,
      schedule: {
        phase1End: 20,
        phase2End: 60,
        phase1: [],
        phase2: ['mw', 'logp', 'qed', 'sa'],
        phase3: ['mw', 'logp', 'qed', 'sa', 'cyp', 'herg', 'caco2'],
      },
    });
    const seed = [molecule('seed', [0, 0], 0.1)];
    const result = await service.runSearchLoop(deps, config, seed);
    const mains = mainGenerates(calls);
    assert.equal(mains.length, 61, 'the loop must run one generation request per round up to maxRounds');
    assert.deepEqual(mains[0].activeSet, [], 'rounds [0,20) must carry no ADMET constraints');
    assert.deepEqual(mains[19].activeSet, [], 'round 19 is still inside phase 1');
    assert.deepEqual(
      mains[20].activeSet,
      ['mw', 'logp', 'qed', 'sa'],
      'round 20 must switch to the phase-2 constraint set',
    );
    assert.deepEqual(mains[59].activeSet, ['mw', 'logp', 'qed', 'sa'], 'round 59 is still phase 2');
    assert.deepEqual(
      mains[60].activeSet,
      ['mw', 'logp', 'qed', 'sa', 'cyp', 'herg', 'caco2'],
      'round 60 must activate all seven constraints',
    );
    assert.equal(result.rounds, 61, 'the loop must report the executed round count');
    assert.equal(result.evaluations.length, 1, 'empty rounds must not spend budget on evaluation');
    assert.equal(result.dualHistory.length, 61, 'every round must be recorded in the dual history');
    assert.ok(
      result.dualHistory.every((entry) => entry.skipped === true),
      'rounds without a valid, novel candidate must be recorded as skipped',
    );
    assert.equal(
      repairGenerates(calls).length,
      61,
      'each empty round must issue exactly one repair request before continuing',
    );
    assert.equal(
      mains.length + repairGenerates(calls).length,
      calls.filter((call) => call.kind === 'generate').length,
      'no extra generation requests may be issued',
    );
    done.push('curriculum-boundaries-and-empty-rounds');
  }

  /* ------------------------------------------------------------------ */
  /* 2. Eq.3/4/5 across an expansion: strict acceptance under one active  */
  /*    set, gamma growth only on violation, rho reset at expansion while */
  /*    multipliers are retained, update from the retained incumbent.     */
  /* ------------------------------------------------------------------ */
  {
    const script = [
      { proposals: [molecule('c0', [1, 0], 0.25, { mw: 1.0, logp: 1.0 })] },
      { proposals: [molecule('c1', [2, 0], 0.30, { mw: 1.0 })] },
      { proposals: [molecule('c2', [3, 0], 0.28, {})] },
      { proposals: [molecule('c3', [4, 0], 0.50, { mw: 0.0, logp: 1.0 })] },
    ];
    const { deps, calls } = scriptedDeps(script);
    const config = makeConfig({
      budget: 20,
      maxRounds: 4,
      schedule: { phase1End: 1, phase2End: 3, phase1: [], phase2: ['mw'], phase3: ['mw', 'logp'] },
      rho0: 2,
      gamma: 1.5,
      stagnationTrigger: 99,
    });
    const seed = [molecule('seed', [0, 0], 0.2)];
    const result = await service.runSearchLoop(deps, config, seed);
    const mains = mainGenerates(calls);

    assert.deepEqual(
      mains.map((call) => call.activeSet),
      [[], ['mw'], ['mw'], ['mw', 'logp']],
      'the active constraint set must follow the configured phase boundaries',
    );
    assert.deepEqual(
      result.acceptedTrajectory.map((entry) => entry.accepted),
      [true, true, true, false],
      'acceptance must follow the strict incumbent comparison under the current active set',
    );
    assert.equal(
      result.acceptedTrajectory[3].state.id,
      'c2',
      'a rejected proposal must retain the incumbent as the next state',
    );

    assert.equal(result.dualHistory[0].rho, 2, 'rho must start at rho0');
    assert.equal(result.dualHistory[1].rho, 3, 'rho must grow by gamma when the accepted state violates');
    assert.equal(result.dualHistory[2].rho, 3, 'a feasible accepted state must leave rho unchanged');
    assert.equal(result.dualHistory[2].multipliers.mw, 2, 'lambda must accumulate rho * violation');
    assert.equal(result.dualHistory[3].rho, 2, 'expanding the active set must reset rho to rho0');
    assert.equal(
      result.dualHistory[3].multipliers.mw,
      2,
      'expanding the active set must retain the existing multipliers',
    );
    assert.equal(
      result.dualHistory[3].totalViolation,
      0,
      'the dual update must read the retained incumbent, not the rejected candidate',
    );
    done.push('lagrangian-acceptance-and-dual-update');
  }

  /* ------------------------------------------------------------------ */
  /* 3. <=5 candidate cap, validity/global-novelty filter, exactly one    */
  /*    repair request, then continue without update if still empty.      */
  /* ------------------------------------------------------------------ */
  {
    const seven = [
      molecule('seed', [0, 1], 0.9),
      { ...molecule('bad', [0, 2], 0.99), valid: false },
      molecule('n1', [0, 3], 0.2),
      molecule('n2', [0, 4], 0.5),
      molecule('n3', [0, 5], 0.3),
      molecule('n4', [0, 6], 0.8),
      molecule('n5', [0, 7], 0.95),
    ];
    const script = [{ proposals: seven }, { proposals: [] }];
    const { deps, calls } = scriptedDeps(script);
    const config = makeConfig({
      budget: 20,
      maxRounds: 2,
      maxCandidatesPerRequest: 5,
      schedule: { phase1End: 10, phase2End: 20, phase1: [], phase2: ['mw'], phase3: ['mw'] },
      stagnationTrigger: 99,
    });
    const seed = [molecule('seed', [0, 0], 0.1)];
    const result = await service.runSearchLoop(deps, config, seed);
    const evaluations = calls.filter((call) => call.kind === 'evaluate');

    assert.deepEqual(evaluations[0].ids, ['seed'], 'the seed pool must be scored first');
    assert.deepEqual(
      evaluations[1].ids,
      ['n1', 'n2', 'n3'],
      'only the first five proposals are considered, and duplicates/invalid candidates are dropped before evaluation',
    );
    assert.equal(result.evaluations.length, 4, 'only valid, novel candidates may consume budget');
    assert.equal(mainGenerates(calls).length, 2, 'one generation request per round');
    assert.equal(repairGenerates(calls).length, 1, 'an empty round issues exactly one repair request');
    assert.equal(mainGenerates(calls)[1].repair, false, 'the first request of a round is not a repair');
    assert.equal(result.acceptedTrajectory.length, 1, 'the empty round must not produce an accepted transition');
    assert.equal(result.acceptedTrajectory[0].state.id, 'n2', 'the round-best must be accepted, not the first proposal');
    assert.equal(result.dualHistory[1].skipped, true, 'the empty round must be recorded as skipped');
    assert.equal(result.dualHistory[1].rho, 1, 'a skipped round must not change rho');
    done.push('candidate-cap-filter-and-repair');
  }

  /* ------------------------------------------------------------------ */
  /* 4. Budget bound: evaluation stops at the remaining budget and the    */
  /*    loop terminates before maxRounds.                                 */
  /* ------------------------------------------------------------------ */
  {
    const proposals = [0.1, 0.2, 0.3, 0.4, 0.5].map((target, i) =>
      molecule(`v${i + 1}`, [1, i], target));
    const { deps, calls } = scriptedDeps([{ proposals }]);
    const result = await service.runSearchLoop(
      deps,
      makeConfig({ budget: 3, maxRounds: 5, schedule: { phase1End: 10, phase2End: 20, phase1: [], phase2: ['mw'], phase3: ['mw'] } }),
      [molecule('seed', [0, 0], 0.05)],
    );
    const evaluations = calls.filter((call) => call.kind === 'evaluate');
    assert.deepEqual(evaluations[1].ids, ['v1', 'v2'], 'only the remaining budget may be evaluated');
    assert.equal(result.evaluations.length, 3, 'evaluations must stop exactly at budget');
    assert.equal(result.rounds, 1, 'the loop must stop once the budget is spent, before maxRounds');
    assert.equal(mainGenerates(calls).length, 1, 'no extra round may start after the budget is spent');
    done.push('budget-bound');
  }

  /* ------------------------------------------------------------------ */
  /* 5. Round-best by current objective, Reviewer on scored outcomes,     */
  /*    transition recording (incumbent -> round-best), feedback reuse.   */
  /* ------------------------------------------------------------------ */
  {
    const script = [
      {
        proposals: [
          molecule('hi', [1, 0], 0.9, { mw: 2 }),
          molecule('lo', [1, 1], 0.7, {}),
        ],
      },
      { proposals: [] },
    ];
    const { deps, calls } = scriptedDeps(script);
    const config = makeConfig({
      budget: 20,
      maxRounds: 2,
      schedule: { phase1End: 0, phase2End: 10, phase1: [], phase2: ['mw'], phase3: ['mw'] },
      stagnationTrigger: 99,
    });
    const seed = [molecule('seed', [0, 0], 0.0)];
    const result = await service.runSearchLoop(deps, config, seed);
    const reviews = calls.filter((call) => call.kind === 'review');
    const mains = mainGenerates(calls);

    assert.equal(
      result.acceptedTrajectory[0].state.id,
      'lo',
      'the round-best must maximize the current Lagrangian objective, not the raw target score',
    );
    assert.equal(reviews.length, 1, 'the Reviewer must be invoked exactly once per scored round');
    assert.equal(reviews[0].accepted, 'lo', 'the Reviewer must receive the accepted state');
    assert.deepEqual(reviews[0].activeSet, ['mw'], 'the Reviewer must receive the active constraint set');
    assert.deepEqual(reviews[0].multipliers, {}, 'the Reviewer must receive the pre-update multipliers');
    assert.equal(result.archive.length, 1, 'one evaluated round must record one transition');
    assert.deepEqual(result.archive[0].sourceFeatures, [0, 0], 'the transition source is the incumbent');
    assert.deepEqual(result.archive[0].targetFeatures, [1, 1], 'the transition target is the round-best');
    assert.equal(result.archive[0].deltaTarget, 0.7, 'the transition must record the target-score delta');
    assert.equal(result.archive[0].deltaCombined, 0.7, 'the transition must record the combined-objective delta');
    assert.equal(result.archive[0].eligible, true, 'an improvement must be archived as eligible');
    assert.deepEqual(
      mains[1].feedback,
      { priority: 'expand-candidate-space' },
      'Reviewer feedback must be carried into the next round generation request',
    );
    done.push('round-best-reviewer-and-transition');
  }

  /* ------------------------------------------------------------------ */
  /* 6. Bounded recovery anchors after stagnation, cleared on acceptance. */
  /*    Also: a rejected candidate must not drive the dual update.        */
  /* ------------------------------------------------------------------ */
  {
    const script = [
      { proposals: [molecule('hi', [2, 0], 0.9, { mw: 3 })] },
      { proposals: [molecule('ok', [3, 0], 0.3, {})] },
      { proposals: [] },
    ];
    const { deps, calls } = scriptedDeps(script);
    const config = makeConfig({
      budget: 20,
      maxRounds: 3,
      schedule: { phase1End: 0, phase2End: 10, phase1: [], phase2: ['mw'], phase3: ['mw'] },
      stagnationTrigger: 1,
      maxAnchors: 2,
      retrievalK: 0,
    });
    const seed = [molecule('seed', [0, 0], 0.2)];
    const result = await service.runSearchLoop(deps, config, seed);
    const mains = mainGenerates(calls);

    assert.equal(result.acceptedTrajectory[0].accepted, false, 'the infeasible high-target proposal must be rejected');
    assert.deepEqual(
      mains[1].anchors,
      ['hi'],
      'after a non-improving round the recovery anchors must carry the infeasible high-target proposal',
    );
    assert.equal(mains[2].anchors.length, 0, 'an accepted round must clear the recovery anchors');
    assert.equal(result.dualHistory[0].multipliers.mw, 0, 'the dual update must use the retained incumbent violations');
    assert.equal(result.dualHistory[0].rho, 1, 'a rejected proposal must not grow rho through its own violation');
    done.push('recovery-anchors');
  }

  /* ------------------------------------------------------------------ */
  /* 7. Chemical-CER replay: eligibility before similarity, ascending    */
  /*    distance, k cap, ineligible transitions excluded.                */
  /* ------------------------------------------------------------------ */
  {
    const script = [
      { proposals: [molecule('c1', [1, 0], 0.2, {})] },
      { proposals: [molecule('c2', [0, 3], 0.3, {})] },
      { proposals: [molecule('c3', [0, 4], 0.25, {})] },
      { proposals: [molecule('c4', [0, 5], 0.05, {})] },
    ];
    const schedule = { phase1End: 0, phase2End: 10, phase1: [], phase2: ['mw'], phase3: ['mw'] };

    const wide = scriptedDeps(script);
    const wideResult = await service.runSearchLoop(
      wide.deps,
      makeConfig({ budget: 20, maxRounds: 4, schedule, retrievalK: 2, archiveCapacity: 10, stagnationTrigger: 99 }),
      [molecule('seed', [0, 0], 0.0)],
    );
    const wideMains = mainGenerates(wide.calls);
    assert.deepEqual(wideMains[0].experiences, [], 'no transition exists before the first round');
    assert.deepEqual(wideMains[1].experiences, [[0, 0]], 'the archive records incumbent -> round-best per scored round');
    assert.deepEqual(
      wideMains[2].experiences,
      [[0, 0], [1, 0]],
      'retrieval must be ordered by ascending L2 distance from the incumbent fingerprints',
    );
    assert.deepEqual(
      wideMains[3].experiences,
      [[0, 0], [1, 0]],
      'non-improving transitions are archived but must not be retrieved, and k must cap the result',
    );
    assert.equal(wideResult.archive.length, 4, 'one transition per scored round');
    assert.equal(wideResult.archive[2].eligible, false, 'a non-improving transition must be archived as ineligible');
    assert.equal(wideResult.archive[2].deltaTarget, -0.05, 'the transition must record the negative target delta');

    const narrow = scriptedDeps(script);
    await service.runSearchLoop(
      narrow.deps,
      makeConfig({ budget: 20, maxRounds: 4, schedule, retrievalK: 1, archiveCapacity: 10, stagnationTrigger: 99 }),
      [molecule('seed', [0, 0], 0.0)],
    );
    assert.deepEqual(
      mainGenerates(narrow.calls)[3].experiences,
      [[0, 0]],
      'retrievalK must bound the replay context to the nearest eligible transitions',
    );
    done.push('chemical-cer-replay');
  }

  /* ------------------------------------------------------------------ */
  /* 8. Service contract boundaries (declared host API, not pure math).   */
  /* ------------------------------------------------------------------ */
  {
    const { deps } = scriptedDeps([]);
    await assert.rejects(
      () => service.runSearchLoop({}, makeConfig({}), [molecule('seed', [0, 0], 0.1)]),
      TypeError,
      'the controller must reject missing host callbacks',
    );
    await assert.rejects(
      () => service.runSearchLoop(deps, makeConfig({ budget: 0 }), [molecule('seed', [0, 0], 0.1)]),
      RangeError,
      'the controller must reject a non-positive budget',
    );
    await assert.rejects(
      () => service.runSearchLoop(deps, makeConfig({}), []),
      RangeError,
      'the controller must reject an empty seed pool',
    );
    const empty = scriptedDeps([]);
    const result = await service.runSearchLoop(
      empty.deps,
      makeConfig({ budget: 5, maxRounds: 0, schedule: { phase1End: 1, phase2End: 2, phase1: [], phase2: ['mw'], phase3: ['mw'] } }),
      [molecule('seed', [0, 0], 0.1)],
    );
    assert.equal(result.rounds, 0, 'maxRounds=0 must execute no round');
    assert.equal(empty.calls.filter((call) => call.kind === 'generate').length, 0, 'maxRounds=0 must issue no request');
    done.push('service-contract-boundaries');
  }

  /* ------------------------------------------------------------------ */
  /* 9. Runtime-context registration (real systemPrompt service).        */
  /* ------------------------------------------------------------------ */
  {
    assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'the host must expose the systemPrompt service');
    const assembly = await ctx.systemPrompt.assemble({});
    const contexts = Array.isArray(assembly && assembly.contexts) ? assembly.contexts : [];
    const entry = contexts.find((context) => context && context.name === CONTEXT_NAME);
    assert.ok(entry, `the plugin must register the runtime context "${CONTEXT_NAME}"`);
    const text = String(entry.text ?? '');
    assert.ok(text.includes(SERVICE), 'the runtime context must name the installed orchestration service');
    assert.ok(text.includes('rho0='), 'the runtime context must expose the controller defaults');
    done.push('runtime-context-registration');
  }

  return { ok: true, entryId: meta.entryId, role: meta.role, covered: done };
}

/* ------------------------- integration checks ------------------------- */

function shellDefinition(ctx, assert, scope) {
  const definitions = scope === undefined ? ctx.tools.definitions() : ctx.tools.definitions(scope);
  assert.ok(Array.isArray(definitions) && definitions.length > 0, 'the host must expose real tool definitions');
  const definition = definitions.find((item) => item && (item.name === 'bash' || item.name === 'Bash' || item.name === 'shell'));
  assert.ok(definition, 'the host must expose the native shell tool for this task');
  const parameters = definition.parameters ?? {};
  const required = Array.isArray(parameters.required) ? parameters.required : [];
  assert.ok(
    required.includes('command') || Object.keys(parameters.properties ?? {}).includes('command'),
    `the shell tool (${definition.name}) must accept a command argument`,
  );
  return definition;
}

function shellArguments(definition, command) {
  const properties = Object.keys((definition.parameters && definition.parameters.properties) ?? {});
  const args = { command };
  if (properties.includes('description')) args.description = 'Record round-orchestrator decisions';
  return args;
}

function assistantTexts(events) {
  const texts = [];
  const list = Array.isArray(events) ? events : [];
  for (const event of list) {
    if (!event || typeof event !== 'object') continue;
    const type = typeof event.type === 'string' ? event.type : '';
    const data = event.data ?? {};
    const isAssistant = /assistant/i.test(type) || data.role === 'assistant';
    if (!isAssistant || /stream/i.test(type)) continue;
    const content = data.content ?? (data.message && data.message.content);
    const text = blockText(content).trim();
    if (text !== '') texts.push(text);
  }
  return texts;
}

export async function integrationCheck(ctx, assert, meta = {}) {
  const { runTask } = meta;
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the runTask capability');
  const service = requireService(ctx, assert);
  const done = [];

  /* ------------------------------------------------------------------ */
  /* Stage 1: the registered runtime context must be model-visible in a   */
  /* real agent turn (context injection, not a static file).              */
  /* ------------------------------------------------------------------ */
  {
    const assembly = await ctx.systemPrompt.assemble({});
    const contexts = Array.isArray(assembly && assembly.contexts) ? assembly.contexts : [];
    const entry = contexts.find((context) => context && context.name === CONTEXT_NAME);
    assert.ok(entry, `the plugin must register the runtime context "${CONTEXT_NAME}"`);

    const stage1 = await runTask({
      prompt: 'Report the penalty defaults of the round orchestrator available in this session.',
      responses: ['rho0=1, gamma=1.5, rhoMax=100'],
    });
    assert.ok(Array.isArray(stage1.requests) && stage1.requests.length >= 1, 'the turn must issue a real model request');
    const visible = requestText(stage1.requests[0]);
    assert.ok(
      visible.includes(SERVICE),
      'the plugin runtime context must reach the model-visible messages of a real turn',
    );
    assert.ok(
      /round-based external-state search/i.test(visible),
      'the injected context body must be the plugin contribution, not an unrelated mention',
    );
    assert.equal(
      visible.split(SERVICE).length - 1,
      1,
      'the runtime context must be injected exactly once into the request',
    );
    assert.ok(
      assistantTexts(stage1.events).length >= 1,
      'the real turn must complete with an assistant message',
    );
    assert.equal(typeof service.runSearchLoop, 'function', 'the same turn must see the installed controller service');
    done.push('stage-context-injection');
  }

  /* ------------------------------------------------------------------ */
  /* Stage 2: a real turn whose shell call, tool result and answer are    */
  /* bound to the controller's own decisions (curriculum, acceptance,     */
  /* repair request).                                                     */
  /* ------------------------------------------------------------------ */
  {
    const script = [
      { proposals: [molecule('a0', [1, 0], 0.3, {})] },
      { proposals: [] },
      { proposals: [molecule('a1', [0, 1], 0.25, { mw: 0.5 })] },
      { proposals: [molecule('a2', [2, 0], 0.4, {})] },
      { proposals: [molecule('a3', [0, 2], 0.45, {})] },
    ];
    const { deps, calls } = scriptedDeps(script);
    const config = makeConfig({
      budget: 12,
      maxRounds: 4,
      schedule: { phase1End: 1, phase2End: 3, phase1: [], phase2: ['mw'], phase3: ['mw', 'logp'] },
      rho0: 1,
      gamma: 1.5,
      stagnationTrigger: 9,
      retrievalK: 2,
    });
    const result = await service.runSearchLoop(deps, config, [molecule('seed', [0, 0], 0.2)]);

    const mains = mainGenerates(calls);
    const repairs = repairGenerates(calls);
    const activeByRound = mains.map((call) => call.activeSet);
    const repairRounds = [...new Set(repairs.map((call) => call.round))].sort((a, b) => a - b);
    const finalAccepted = result.acceptedTrajectory[result.acceptedTrajectory.length - 1].state.id;

    assert.deepEqual(
      activeByRound,
      [[], ['mw'], ['mw'], ['mw', 'logp']],
      'the controller must drive the curriculum transitions of this run',
    );
    assert.equal(result.rounds, 4, 'the controller must report the executed rounds');
    assert.deepEqual(repairRounds, [1], 'the empty round must produce exactly one repair round');
    assert.equal(repairs.length, 1, 'only one repair request may be issued for the empty round');
    assert.equal(finalAccepted, 'a3', 'the final accepted state must follow acceptance and retention');
    assert.equal(result.acceptedTrajectory[1].accepted, false, 'the repaired infeasible proposal must be rejected');
    assert.equal(result.dualHistory[1].multipliers.mw, 0, 'the rejected round must update from the retained incumbent');

    const evidence = `round3=${activeByRound[3].join('+')};final=${finalAccepted};repairs=${repairRounds.join(',')}`;
    const shell = shellDefinition(ctx, assert);
    const command = `echo "${evidence}"`;
    const prompt = 'The round orchestrator has finished its run. Use the shell tool to print exactly one line '
      + 'recording its round-3 active constraints, its final accepted molecule id and the rounds that needed a '
      + 'repair request, formatted as round3=<values>;final=<id>;repairs=<rounds>. Then reply with that line and nothing else.';

    const stage2 = await runTask({
      prompt,
      responses: [
        { tool: shell.name, arguments: shellArguments(shell, command) },
        evidence,
      ],
      before(agent) {
        assert.ok(agent, 'the turn must provide the real agent to before()');
        const scoped = shellDefinition(ctx, assert, agent);
        assert.equal(scoped.name, shell.name, 'the agent-scoped tool view must expose the same shell tool');
        assert.equal(typeof service.runSearchLoop, 'function', 'the installed controller must stay reachable inside the turn');
      },
      after(agent, outcome) {
        const requests = Array.isArray(outcome && outcome.requests) ? outcome.requests : [];
        assert.ok(requests.length >= 2, 'the shell call must produce a second real model request');
        const visible = requestText(requests[0]);
        assert.ok(
          visible.includes('has finished its run'),
          'the task input must reach the model through the real request',
        );
        assert.ok(
          visible.includes(SERVICE),
          'the plugin runtime context must be present in the controller-driven turn as well',
        );
        const toolText = toolResultText(requests[requests.length - 1]);
        assert.ok(
          toolText.includes(evidence),
          `the executed shell result must carry the controller decisions, got: ${toolText.slice(0, 300)}`,
        );
        const texts = assistantTexts(outcome.events);
        assert.ok(
          texts.some((text) => text.includes(evidence)),
          `the assistant answer must be bound to the controller decisions, got: ${texts.join(' | ').slice(0, 300)}`,
        );
      },
    });

    assert.ok(Array.isArray(stage2.requests) && stage2.requests.length >= 2, 'stage 2 must execute the shell step');
    assert.equal(typeof service.runSearchLoop, 'function', 'the controller service must remain live after the turn');
    done.push('stage-controller-driven-turn');
  }

  return { ok: true, entryId: meta.entryId, role: meta.role, covered: done };
}