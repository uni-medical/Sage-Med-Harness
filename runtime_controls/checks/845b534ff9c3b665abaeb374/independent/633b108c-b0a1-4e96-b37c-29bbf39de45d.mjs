// LOCKED: false
/**
 * Independent host-behaviour acceptance for dsh-plugin:user/added/b001e9346b9be42d139d14cc
 * (LPT bounded-stage orchestrator, role: orchestration).
 *
 * Paper control flow (LPT, Uckelmann 2026):
 *  - fixed orchestration of stages, ordered, each with a skill as system prompt and the
 *    previous stage's JSON handoff (or the user prompt) as the user prompt;
 *  - every stage runs a bounded agentic loop: max 30 tool turns by default, a response
 *    without a tool call ends the stage, plus token (150k default) and cost budgets;
 *  - an interrupted stage restarts from the beginning; completed stages are cached and
 *    the pipeline resumes from the last completed stage;
 *  - the trailing JSON handoff of each report is parsed and deterministically checked
 *    against required fields before downstream use;
 *  - design phase: pilot (100) -> calibration (570) -> deterministic verdict
 *    (SCALE_UP / SCALE_UP_PARTIAL / ITERATE / STOP) sizing production towards 50 hits
 *    under a 120 GPU-hour budget.
 *
 * These decisions are the control loop itself, so the integration check requires them to
 * drive a REAL DSH agent: stage prompts delivered as model-visible system/user turns,
 * tool turns executed, turn limits enforced, and handoff validation gating the next stage
 * in the same session. Native AgentFactory must stay intact (extension, not replacement).
 *
 * The pure-function checks are kept independent of the installed self-tests: every numeric
 * expectation below is recomputed from the declared thresholds in the paper.
 */

const SERVICE_NAME = 'lptOrchestrator';
const DEFAULT_STAGE_IDS = ['target-selection', 'literature-analysis', 'structure-analysis', 'design'];
const PROMPT_PREFIX = 'lpt-orchestrator';

/** Text blocks of a request's messages only; never walk the whole request object. */
function requestText(request) {
  const parts = [];
  for (const message of request?.messages ?? []) {
    const content = message?.content;
    if (typeof content === 'string') parts.push(content);
    else if (Array.isArray(content)) {
      for (const part of content) {
        if (part && part.type === 'text' && typeof part.text === 'string') parts.push(part.text);
      }
    }
  }
  return parts.join('\n');
}

/** Text of a persisted event, honouring the per-event-type message shape. */
function eventText(event) {
  const data = event?.data;
  if (typeof data?.content === 'string') return data.content;
  if (Array.isArray(data?.content)) {
    return data.content.filter((p) => p && p.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('\n');
  }
  if (typeof data?.message?.content === 'string') return data.message.content;
  if (Array.isArray(data?.message?.content)) {
    return data.message.content.filter((p) => p && p.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('\n');
  }
  return '';
}

function requireService(ctx, assert) {
  const svc = ctx.reflect.get(SERVICE_NAME);
  assert.ok(svc && typeof svc === 'object', `registered service ${SERVICE_NAME} must be resolvable through ctx.reflect.get`);
  for (const method of ['buildStagePlan', 'runPipeline', 'runDesignScaleDecision', 'extractHandoff', 'validateHandoff', 'calibrationVerdict', 'evaluateLoopBudget']) {
    assert.equal(typeof svc[method], 'function', `${SERVICE_NAME}.${method} must be a function`);
  }
  return svc;
}

export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'orchestration', 'this entry declares the orchestration role');
  assert.ok(ctx && typeof ctx === 'object', 'ctx is required');

  const svc = requireService(ctx, assert);

  // --- real host contributions -------------------------------------------------------
  // The bounded-stage policy must reach the real assembled system prompt.
  const assembled = await ctx.systemPrompt.assemble({});
  const sections = assembled?.sections ?? [];
  const policy = sections.find((s) => /lpt-orchestrator/i.test(String(s?.name ?? '')) || /bounded[- ]stage/i.test(String(s?.text ?? '')));
  assert.ok(policy, 'bounded-stage orchestration policy section must be present in the real system prompt');
  assert.match(String(policy.text ?? ''), /bounded|tool[- ]turn|turn/i, 'policy text must state the bounded loop rule');

  // Native AgentFactory must remain intact: public create/resume must yield a full SDK agent.
  assert.equal(typeof ctx.agents?.create, 'function', 'ctx.agents.create must exist (native factory preserved)');
  assert.equal(typeof ctx.agents?.resume, 'function', 'ctx.agents.resume must exist (native factory preserved)');
  let handle;
  try {
    handle = await ctx.agents.create({ sessionId: `lpt-orchestrator-check-${Date.now()}`, meta: { cwd: process.cwd() } });
    assert.ok(handle && handle.agent, 'agents.create must return { agent, dispose }');
    const agent = handle.agent;
    for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
      assert.equal(typeof agent[method], 'function', `native agent.${method} must exist after plugin load`);
    }
    assert.ok(agent.session && typeof agent.session.append === 'function', 'native agent must own a real session with append');
    assert.equal(typeof handle.dispose, 'function', 'agents.create must return a dispose handle');
  } finally {
    if (handle && typeof handle.dispose === 'function') await handle.dispose();
  }

  // --- fixed stage plan --------------------------------------------------------------
  const userInput = '设计 PD-L1 抑制剂';
  const plan = svc.buildStagePlan(userInput);
  assert.equal(plan.length, 4, 'default plan must contain the four declared stages');
  assert.deepEqual(plan.map((p) => p.id), DEFAULT_STAGE_IDS, 'stage order must be fixed target-selection -> literature-analysis -> structure-analysis -> design');
  assert.ok(plan.every((p) => p.systemPromptId === `${PROMPT_PREFIX}:${p.skill}`), 'each stage must map its skill to a system prompt identifier');
  assert.equal(plan[0].userPrompt, userInput, 'first stage receives the user input as user prompt');
  assert.deepEqual(plan.slice(1).map((p) => p.userPrompt), [null, null, null], 'later stages receive handoffs, not the raw user input');
  assert.deepEqual(plan.map((p) => p.maxToolTurns), [30, 30, 30, 30], 'default bounded loop is 30 tool turns per stage');
  assert.deepEqual(plan.map((p) => p.tokenBudget), [150000, 150000, 150000, 150000], 'default per-stage token ceiling is 150k');

  // --- bounded loop budget: boundaries are inclusive and per-dimension ---------------
  const budget = (over) => svc.evaluateLoopBudget({
    toolTurns: 0, tokensUsed: 0, costUsed: 0, maxToolTurns: 30, tokenBudget: 150000, costBudget: null, ...over,
  });
  assert.deepEqual(budget({ toolTurns: 30 }), { stop: true, reason: 'turn-limit' }, 'turn count equal to the limit stops the stage');
  assert.equal(budget({ toolTurns: 29 }).stop, false, 'one turn below the limit keeps the stage running');
  assert.equal(budget({ tokensUsed: 150000 }).reason, 'token-limit', 'token usage equal to the ceiling stops the stage');
  assert.equal(budget({ tokensUsed: 149999 }).stop, false, 'token usage below the ceiling keeps the stage running');
  assert.equal(budget({ costUsed: 0.42, costBudget: 0.42 }).reason, 'cost-limit', 'cost equal to the cap stops the stage');
  assert.equal(budget({ costUsed: 0.41, costBudget: 0.42 }).stop, false, 'cost below the cap keeps the stage running');
  assert.equal(budget({ costUsed: 99, costBudget: null }).stop, false, 'no cost budget means cost never stops the stage');

  // --- calibration verdict: thresholds recomputed from the paper --------------------
  const verdict = (hits, evaluated, pessimisticGpuHours) => svc.calibrationVerdict({
    hits, evaluated, pessimisticGpuHours, budgetGpuHours: 120, productionAim: 50,
  });
  assert.deepEqual(verdict(0, 570, 10), { verdict: 'STOP', hitRate: 0, productionScale: 0, reducedAim: 0 }, 'no hits stops the campaign');
  assert.equal(verdict(4, 570, 10).verdict, 'ITERATE', 'fewer than 5 hits iterates');
  assert.equal(verdict(5, 570, 120).verdict, 'SCALE_UP', 'exactly 5 hits with cost at the budget scales up (inclusive threshold)');
  assert.equal(verdict(5, 570, 120).productionScale, 50, 'SCALE_UP runs production at the full aim');
  const partial = verdict(10, 570, 150);
  assert.equal(partial.verdict, 'SCALE_UP_PARTIAL', 'cost over budget within 1.5x yields a partial scale-up');
  assert.equal(partial.productionScale, Math.floor((120 / 150) * 50), 'partial production scale is the affordable share of the aim');
  assert.equal(partial.productionScale, 40);
  assert.ok(Math.abs(partial.hitRate - 10 / 570) < 1e-12, 'hitRate is hits/evaluated, recomputed independently');
  const partial2 = verdict(10, 570, 170);
  assert.equal(partial2.verdict, 'SCALE_UP_PARTIAL', '1.417x over budget still fits the 1.5x partial factor');
  assert.equal(partial2.productionScale, 35, 'affordable aim at 170 GPU-hours is floor(120/170*50) = 35, above the 5-design floor');
  assert.equal(verdict(10, 570, 180).verdict, 'SCALE_UP_PARTIAL', 'exactly 1.5x over budget is still partial (inclusive boundary)');
  assert.equal(verdict(10, 570, 180).productionScale, 33, 'affordable aim at 180 GPU-hours is floor(120/180*50) = 33');
  assert.equal(verdict(10, 570, 180.0001).verdict, 'ITERATE', 'beyond 1.5x over budget the campaign iterates');
  assert.equal(verdict(10, 570, 500).verdict, 'ITERATE', 'far over budget iterates');

  // --- design phase: pilot then calibration, ordered and sized ----------------------
  const calls = [];
  const decision = await svc.runDesignScaleDecision({
    runBatch: async ({ phase, scale }) => {
      calls.push({ phase, scale });
      if (phase === 'pilot') return { ok: true };
      return { hits: 10, evaluated: 570, pessimisticGpuHours: 150 };
    },
  });
  assert.deepEqual(calls.map((c) => c.phase), ['pilot', 'calibration'], 'design batch phases run pilot before calibration');
  assert.deepEqual(calls.map((c) => c.scale), [100, 570], 'pilot and calibration use the declared default scales');
  assert.equal(decision.verdict, 'SCALE_UP_PARTIAL', 'calibration outcome drives the partial scale-up verdict');
  assert.equal(decision.productionScale, 40, 'verdict carries the production scale chosen for the campaign');

  const pilotCalls = [];
  const failedPilot = await svc.runDesignScaleDecision({
    runBatch: async ({ phase }) => { pilotCalls.push(phase); return { ok: false }; },
  });
  assert.equal(failedPilot.verdict, 'ITERATE', 'a failed pilot never reaches production');
  assert.equal(failedPilot.reason, 'pilot-failed');
  assert.deepEqual(pilotCalls, ['pilot'], 'pilot failure stops before calibration');

  const stopCalls = [];
  const stopped = await svc.runDesignScaleDecision({
    runBatch: async ({ phase }) => {
      stopCalls.push(phase);
      if (phase === 'pilot') return { ok: true };
      return { hits: 0, evaluated: 570, pessimisticGpuHours: 5 };
    },
  });
  assert.equal(stopped.verdict, 'STOP', 'zero calibration hits stops the campaign');
  assert.equal(stopped.productionScale, 0, 'a stopped campaign produces no production scale');
  assert.deepEqual(stopCalls, ['pilot', 'calibration'], 'calibration is always measured before a stop verdict');

  // --- handoff parse / validate -----------------------------------------------------
  assert.deepEqual(svc.extractHandoff('report\n```json\n{"target":"PD-L1","pdb":"4ZQK"}\n```\n'), { target: 'PD-L1', pdb: '4ZQK' }, 'trailing fenced JSON handoff is parsed');
  assert.deepEqual(svc.extractHandoff('head {"a":1} mid {"b":{"c":2}} tail'), { b: { c: 2 } }, 'balanced fallback takes the last JSON object');
  let threw = false;
  try { svc.extractHandoff('no handoff here'); } catch { threw = true; }
  assert.equal(threw, true, 'a report without a handoff is rejected');
  assert.deepEqual(svc.validateHandoff({ target: 'PD-L1' }, ['target', 'pdb']), { ok: false, missing: ['pdb'] }, 'missing required fields are reported');
  assert.deepEqual(svc.validateHandoff({ target: 'PD-L1', pdb: '4ZQK' }, ['target', 'pdb']).ok, true, 'complete handoff passes validation');
  assert.deepEqual(svc.validateHandoff(null, ['target']), { ok: false, missing: ['<root>'] }, 'non-object handoff is rejected');

  // --- pipeline control: chaining, interruption, resume -----------------------------
  const seen = [];
  const chained = await svc.runPipeline({
    userInput,
    executor: async ({ systemPromptId, userPrompt }) => {
      seen.push({ systemPromptId, userPrompt });
      const n = seen.length;
      return { report: `stage ${n}\n\`\`\`json\n{"step":${n}}\n\`\`\``, toolTurns: 1, tokensUsed: 10, costUsed: 0 };
    },
  });
  assert.equal(chained.status, 'completed', 'a valid pipeline completes');
  assert.equal(seen.length, 4, 'exactly one bounded loop per declared stage');
  assert.deepEqual(seen.map((s) => s.systemPromptId), DEFAULT_STAGE_IDS.map((id) => `${PROMPT_PREFIX}:${id}`), 'stages execute in declared order with their own skill prompt');
  assert.equal(seen[0].userPrompt, userInput, 'stage 1 is prompted with the user input');
  assert.equal(seen[1].userPrompt, JSON.stringify({ step: 1 }), 'stage 2 is prompted with the parsed stage-1 handoff JSON');
  assert.equal(seen[3].userPrompt, JSON.stringify({ step: 3 }), 'stage 4 is prompted with the stage-3 handoff JSON');
  assert.deepEqual(chained.finalHandoff, { step: 4 }, 'final handoff comes from the last stage report');

  const interrupted = await svc.runPipeline({
    userInput,
    executor: async () => ({ report: 'partial report with no handoff', toolTurns: 30, tokensUsed: 0, costUsed: 0 }),
  });
  assert.equal(interrupted.status, 'interrupted', 'hitting the turn limit interrupts the stage');
  assert.equal(interrupted.reason, 'turn-limit', 'the interruption reason names the exhausted budget');
  assert.equal(interrupted.results.length, 0, 'an interrupted stage leaves no completed-stage record (it restarts from the beginning)');
  assert.equal(interrupted.completed.size, 0, 'an interrupted stage is not cached');

  const tokenInterrupted = await svc.runPipeline({
    userInput,
    executor: async () => ({ report: 'partial', toolTurns: 1, tokensUsed: 150000, costUsed: 0 }),
  });
  assert.equal(tokenInterrupted.status, 'interrupted', 'a token-ceiling interruption also stops the pipeline');
  assert.equal(tokenInterrupted.reason, 'token-limit');

  const resumedCalls = [];
  const resumed = await svc.runPipeline({
    userInput,
    completed: new Map([['target-selection', { report: 'cached stage 1', handoff: { target: 'PD-L1' } }]]),
    executor: async ({ userPrompt }) => {
      resumedCalls.push(userPrompt);
      return { report: '```json\n{"target":"PD-L1","done":true}\n```', toolTurns: 1, tokensUsed: 1, costUsed: 0 };
    },
  });
  assert.equal(resumed.status, 'completed', 'a run with a cached first stage completes');
  assert.equal(resumed.results[0].resumed, true, 'the cached stage is reported as resumed');
  assert.equal(resumedCalls.length, 3, 'only the three remaining stages execute');
  assert.equal(resumedCalls[0], JSON.stringify({ target: 'PD-L1' }), 'resume feeds the cached handoff into the next stage');

  const invalidHandoff = await svc.runPipeline({
    userInput,
    executor: async () => ({ report: 'no json at all', toolTurns: 1, tokensUsed: 1, costUsed: 0 }),
  });
  assert.equal(invalidHandoff.status, 'handoff-invalid', 'an unparsable handoff stops the pipeline before downstream stages');
  assert.equal(invalidHandoff.results.length, 0, 'a stage with an invalid handoff is not treated as completed');
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'orchestration', 'this entry declares the orchestration role');
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the real runTask harness');
  const svc = requireService(ctx, assert);
  assert.equal(typeof ctx.agents?.create, 'function', 'native agents.create must remain available (extension, not replacement)');
  assert.equal(typeof ctx.agents?.resume, 'function', 'native agents.resume must remain available');

  // The host-driven entry: runPipeline({ agent, userInput, config }) must execute the
  // stages on the provided REAL agent, without a caller-injected executor.
  const drive = async (agent, userInput, config) => {
    try {
      return await svc.runPipeline({ agent, userInput, config });
    } catch (error) {
      assert.fail(`runPipeline must drive the real DSH agent when given { agent, userInput, config }: ${error?.message ?? error}`);
    }
  };

  const twoStageConfig = (firstExtra = {}, secondExtra = {}) => ({
    stages: [
      { id: 'target-selection', skill: 'target-selection', requiredHandoffFields: ['target', 'pdb'], ...firstExtra },
      { id: 'literature-analysis', skill: 'literature-analysis', requiredHandoffFields: ['target', 'pdb'], ...secondExtra },
    ],
  });

  // Stage 1: bounded loop with one real tool turn, handoff chained into stage 2.
  const userInput = '设计阻断 PD-L1 的抑制剂';
  let driven;
  await runTask({
    prompt: '执行有界阶段编排。',
    responses: [
      { tool: 'bash', arguments: { command: 'echo lpt-stage-1' } },
      '第一阶段报告：选定 PD-L1。\n```json\n{"target":"PD-L1","pdb":"4ZQK"}\n```',
      '第二阶段报告：确认界面残基。\n```json\n{"target":"PD-L1","pdb":"4ZQK","hotspots":["A:56"]}\n```',
      '流程结束。',
    ],
    before: async (agent) => {
      const plan = svc.buildStagePlan(userInput);
      assert.ok(plan.length >= 1, 'service must produce a stage plan inside the real task');
      driven = await drive(agent, userInput, twoStageConfig());
    },
    after: async (agent, { requests, events }) => {
      const texts = (requests ?? []).map(requestText);
      const first = texts.findIndex((t) => t.includes('target-selection') && t.includes(userInput));
      assert.ok(first >= 0, 'stage-1 skill prompt and the user input must be delivered to the real model request');
      assert.ok(texts.length > first + 1, 'a real tool turn must produce a follow-up request inside the stage loop');
      assert.ok(!texts[first + 1].includes('literature-analysis'), 'the tool-turn follow-up still belongs to stage 1');
      const second = texts.findIndex((t, i) => i > first && t.includes('literature-analysis'));
      assert.ok(second >= 0, 'stage 2 must be driven after stage 1 completes');
      assert.ok(texts[second].includes('"target":"PD-L1"') && texts[second].includes('4ZQK'), 'stage-1 handoff JSON must reach the stage-2 prompt');
      assert.equal(driven.status, 'completed', 'a valid driven pipeline completes');
      assert.deepEqual(driven.results.map((r) => r.id), ['target-selection', 'literature-analysis'], 'driven results follow the configured stage order');
      const userMessages = (events ?? []).filter((e) => e.type === 'user/message');
      assert.ok(userMessages.some((e) => eventText(e).includes(userInput)), 'the stage user prompt must be persisted as a real user message');
    },
  });

  // Counterexample: turn limit interrupts the stage and never starts the next one.
  let limited;
  await runTask({
    prompt: '再次执行有界阶段编排。',
    responses: [
      { tool: 'bash', arguments: { command: 'echo lpt-turn-limited' } },
      '不应被采纳的阶段报告。',
    ],
    before: async (agent) => {
      const plan = svc.buildStagePlan(userInput);
      assert.ok(plan.length >= 1, 'service must produce a stage plan inside the real task');
      limited = await drive(agent, userInput, twoStageConfig({ maxToolTurns: 1 }));
    },
    after: async (agent, { requests }) => {
      const texts = (requests ?? []).map(requestText);
      assert.equal(limited.status, 'interrupted', 'one tool turn with maxToolTurns=1 must interrupt the bounded stage');
      assert.match(String(limited.reason ?? ''), /turn/i, 'the interruption reason must name the turn budget');
      assert.ok(!texts.some((t) => t.includes('literature-analysis')), 'an interrupted stage must not advance the pipeline to the next stage');
      assert.equal(limited.results.length, 0, 'an interrupted stage leaves no completed record (restart from the beginning)');
    },
  });

  // Counterexample: a handoff missing a required field stops the pipeline.
  let invalid;
  await runTask({
    prompt: '第三次执行有界阶段编排。',
    responses: [
      '第一阶段报告：只有目标。\n```json\n{"target":"PD-L1"}\n```',
      '流程结束。',
    ],
    before: async (agent) => {
      const plan = svc.buildStagePlan(userInput);
      assert.ok(plan.length >= 1, 'service must produce a stage plan inside the real task');
      invalid = await drive(agent, userInput, twoStageConfig());
    },
    after: async (agent, { requests }) => {
      const texts = (requests ?? []).map(requestText);
      assert.equal(invalid.status, 'handoff-invalid', 'a handoff missing a required field must stop the pipeline');
      assert.deepEqual(invalid.missing, ['pdb'], 'the deterministic field check must name the missing handoff field');
      assert.ok(!texts.some((t) => t.includes('literature-analysis')), 'the downstream stage must not run on an invalid handoff');
    },
  });
}