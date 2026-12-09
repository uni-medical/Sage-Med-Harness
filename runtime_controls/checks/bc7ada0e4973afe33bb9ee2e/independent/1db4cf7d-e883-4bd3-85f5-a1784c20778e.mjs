// LOCKED: false
/**
 * Independent acceptance for the MDAgents-style adaptive collaboration orchestrator.
 *
 * Paper control flow (MDAgents, NeurIPS 2024): complexity check (low/moderate/high)
 * -> recruitment (PCP / MDT / ICT) -> analysis & synthesis (solo answer, iterative MDT
 * discussion with at most R rounds and moderator feedback per agent, ICT team reports)
 * -> decision. Consensus dynamics use entropy H = -sum p log2 p (Appendix B), and the
 * moderator review/feedback loop is the mechanism claimed to improve accuracy.
 *
 * Role in the harness: this entry is an "orchestration" EXTENSION, not an AgentFactory
 * replacement. It exposes a prefixed service (mdagentsOrchestrator) that the host agent
 * can consult in a live session, plus a system-prompt section. runPlan is a pure planner/
 * executor loop whose per-step executor is injected by the host; the plugin itself never
 * calls a model. Therefore the checks below deliberately do NOT claim that the plugin
 * replaces the native ReAct loop; they verify the planner/consensus semantics and the
 * one real integration surface it declares: model-visible orchestration guidance plus a
 * live service reachable inside a real DSH session.
 *
 * Pure functions are already covered by the installed self-tests; this file only drives
 * the real installed service and the real host, never imports plugin source, never
 * fabricates ctx, never calls an external model.
 */

const SERVICE_KEY = 'mdagentsOrchestrator';

function contentText(content) {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const block of content) {
    if (typeof block === 'string') out.push(block);
    else if (block && typeof block === 'object' && typeof block.text === 'string') out.push(block.text);
  }
  return out;
}

/** Model-visible text of exactly one request: messages[].content text blocks only. */
function requestText(request) {
  const parts = [];
  const messages = Array.isArray(request && request.messages) ? request.messages : [];
  for (const message of messages) parts.push(...contentText(message && message.content));
  return parts.join('\n');
}

function countOccurrences(text, needle) {
  if (!text || !needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = text.indexOf(needle, from);
    if (at === -1) return count;
    count += 1;
    from = at + needle.length;
  }
}

/** Persisted event body, read per event type contract. */
function eventText(event) {
  const data = event && event.data;
  if (!data) return '';
  const parts = contentText(data.content);
  if (data.message) parts.push(...contentText(data.message.content));
  if (typeof data.text === 'string') parts.push(data.text);
  return parts.join('\n');
}

function consensusEntropy(result) {
  if (!result || typeof result !== 'object') return undefined;
  for (const key of ['normalizedEntropy', 'entropy']) {
    if (typeof result[key] === 'number' && Number.isFinite(result[key])) return result[key];
  }
  return undefined;
}

function requireService(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'host must expose ctx.reflect.get');
  const service = ctx.reflect.get(SERVICE_KEY);
  assert.ok(
    service && typeof service === 'object',
    `orchestration service "${SERVICE_KEY}" must be registered via ctx.provide by the installed plugin`
  );
  for (const method of ['classifyComplexity', 'planCollaboration', 'evaluateConsensus', 'runPlan']) {
    assert.equal(typeof service[method], 'function', `${SERVICE_KEY}.${method} must be a function`);
  }
  return service;
}

function assertOrchestrationGuidance(assembled, assert) {
  const sections = Array.isArray(assembled && assembled.sections) ? assembled.sections : [];
  const texts = sections
    .map((section) => (section && typeof section.text === 'string' ? section.text : ''))
    .filter(Boolean);
  const guidance = texts.find((text) => text.includes(SERVICE_KEY));
  assert.ok(
    guidance,
    `assembled system prompt must carry orchestration guidance naming ${SERVICE_KEY} so a live agent can use it`
  );
  assert.ok(guidance.length >= 20, 'orchestration guidance section must contain actionable text');
  return guidance;
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'orchestration');
  assert.ok(entryId, 'entryId must be provided by the checker');

  const service = requireService(ctx, assert);

  // --- (1) deterministic complexity classification driven by injected rules -----------
  const base = 'A 55-year-old woman with type 2 diabetes on metformin asks about her dose at a routine visit.';
  const plain = service.classifyComplexity({ text: base });
  assert.equal(plain.complexity, 'low', 'plain single-topic query must map to low complexity (PCP level)');
  assert.deepEqual(plain.reasons, [], 'no rule fires for a plain text query, so reasons must be empty');
  assert.equal(plain.score, 0, 'no rule fires for a plain text query, so score must be 0');

  const again = service.classifyComplexity({ text: base });
  assert.deepEqual(again, plain, 'classification must be deterministic for identical input');

  const withModality = service.classifyComplexity({ text: base, modality: 'image' });
  assert.ok(withModality.score > plain.score, 'an image modality marker must raise the rule score');
  assert.ok(withModality.complexity !== 'low', 'a multimodal query must not stay at low complexity (paper: image+text is moderate)');
  assert.ok(withModality.reasons.length > plain.reasons.length, 'the firing modality rule must be reported in reasons');

  const withOptions = service.classifyComplexity({ text: base, optionCount: 5 });
  assert.ok(withOptions.score > plain.score, 'many answer options must be counted by the score');

  const withEvidence = service.classifyComplexity({ text: base, evidenceCount: 8 });
  assert.ok(withEvidence.score > plain.score, 'many evidence entries must be counted by the score');

  const withKeywords = service.classifyComplexity({ text: `${base} The multidisciplinary team requested a differential diagnosis after trauma.` });
  assert.ok(withKeywords.score > plain.score, 'case keywords must be counted by the score');

  const combined = service.classifyComplexity({
    text: `${base} The multidisciplinary team requested a differential diagnosis for comorbid conditions after trauma.`,
    modality: 'video',
    optionCount: 6,
    evidenceCount: 8
  });
  assert.equal(combined.complexity, 'high', 'combined modality, option, evidence and keyword signals must reach high (ICT level)');
  assert.ok(combined.reasons.length >= 3, 'each hit rule must be reported, not only the final label');

  const unknownModality = service.classifyComplexity({ text: base, modality: 'audio' });
  assert.equal(unknownModality.score, plain.score, 'a modality outside the injected weights must not be scored');
  assert.throws(() => service.classifyComplexity({ text: '' }), 'an empty query must be rejected');

  // --- (2) collaboration plans: solo / MDT rounds / ICT reports ----------------------
  const lowPlan = service.planCollaboration('low');
  assert.match(String(lowPlan.strategy).toLowerCase(), /solo|single|pcp/, 'low complexity must plan a solo strategy');
  assert.equal(lowPlan.steps.length, 1, 'a solo plan is exactly one step (ans = Agent(Q))');
  assert.match(String(lowPlan.steps[0].kind).toLowerCase(), /solo|answer/, 'the solo step must be the answer step');
  assert.equal(lowPlan.maxRounds, 0, 'a solo plan has no discussion rounds');

  const moderate2 = service.planCollaboration('moderate', { maxRounds: 2, maxTurnsPerRound: 2 });
  const moderate1 = service.planCollaboration('moderate', { maxRounds: 1, maxTurnsPerRound: 2 });
  const moderate3 = service.planCollaboration('moderate', { maxRounds: 3, maxTurnsPerRound: 2 });
  assert.match(String(moderate2.strategy).toLowerCase(), /mdt|multi|team/, 'moderate complexity must plan an MDT strategy');
  assert.equal(moderate2.maxRounds, 2, 'the configured round cap R must be honoured');
  assert.ok(moderate2.steps.length > moderate1.steps.length, 'the round cap must drive the number of planned steps');
  assert.ok(moderate3.steps.length > moderate2.steps.length, 'a larger round cap must plan more steps');
  assert.ok(
    moderate2.steps.some((step) => /discuss|opinion|turn|mdt/i.test(String(step.kind))),
    'MDT plans must contain collaborative discussion steps'
  );
  assert.ok(
    moderate2.steps.some((step) => /feedback|moderat|review/i.test(String(step.kind))),
    'moderator review/feedback steps are required when consensus is not reached (paper ablation: moderator review)'
  );
  assert.ok(
    moderate2.steps.some((step) => /consensus|agree|check/i.test(String(step.kind))),
    'each round must expose a consensus determination step'
  );
  assert.match(
    String(moderate2.steps[moderate2.steps.length - 1].kind).toLowerCase(),
    /final|decision/,
    'the last MDT step must be the moderator final decision'
  );
  assert.match(JSON.stringify(moderate2.stopConditions || []), /consensus/i, 'early termination on consensus must be declared');

  const high2 = service.planCollaboration('high', { ictTeams: 2 });
  const high3 = service.planCollaboration('high', { ictTeams: 3 });
  const reportsOf = (plan) => plan.steps.filter((step) => /report/i.test(String(step.kind))).length;
  assert.match(String(high2.strategy).toLowerCase(), /ict|integrat|team/, 'high complexity must plan an ICT strategy');
  assert.equal(reportsOf(high2), 2, 'one report step per ICT team (configured team count)');
  assert.equal(reportsOf(high3), 3, 'the ICT team count must drive the number of report steps');
  assert.match(
    String(high2.steps[high2.steps.length - 1].kind).toLowerCase(),
    /final|decision/,
    'the ICT plan must end with the synthesised final decision'
  );
  assert.throws(() => service.planCollaboration('extreme'), 'an unknown complexity label must be rejected');

  // --- (3) consensus: majority share + Appendix B entropy ----------------------------
  const unanimous = service.evaluateConsensus(['A', 'A', 'A', 'A']);
  assert.equal(unanimous.consensus, true, 'unanimous answers must be consensus');
  assert.equal(unanimous.majorityAnswer, 'A');
  assert.equal(unanimous.majorityShare, 1);
  assert.ok(Math.abs(consensusEntropy(unanimous) - 0) < 1e-12, 'unanimity gives entropy 0');

  const split = service.evaluateConsensus(['A', 'B', 'C', 'D']);
  assert.equal(split.consensus, false, 'a four-way split must not be consensus');
  assert.equal(split.majorityShare, 0.25, 'majority share of a four-way split is 0.25');

  // H = -sum p log2 p for p = {2/3, 1/3}; with two unique answers raw == normalized.
  const skewed = service.evaluateConsensus(['A', 'A', 'B']);
  assert.equal(skewed.majorityAnswer, 'A');
  assert.ok(Math.abs(skewed.majorityShare - 2 / 3) < 1e-12, 'majority share must be 2/3');
  assert.ok(
    Math.abs(consensusEntropy(skewed) - 0.9182958340544896) < 1e-9,
    'entropy must equal the Appendix B value -sum p log2 p for p = {2/3, 1/3}'
  );

  const empty = service.evaluateConsensus([]);
  assert.equal(empty.consensus, false, 'no answers cannot be consensus');
  assert.equal(empty.majorityAnswer, null, 'no answers yields no majority answer');
  assert.throws(() => service.evaluateConsensus('A'), 'non-array answers must be rejected');

  // --- (4) plan executor: round/step caps, cancellation, early stop ------------------
  const plan = service.planCollaboration('moderate', { maxRounds: 3, maxTurnsPerRound: 1 });
  const seen = [];
  const early = await service.runPlan(plan, async (step, state) => {
    assert.ok(step && typeof step.kind === 'string', 'executor must receive the planned step');
    assert.ok(state && Array.isArray(state.log), 'executor must receive prior step log');
    seen.push(step.kind);
    if (/consensus/i.test(String(step.kind))) return { answers: ['A', 'A', 'A'] };
    return {};
  });
  assert.equal(early.executed, seen.length, 'executed counter must equal real executor invocations');
  assert.equal(early.log.length, early.executed, 'per-step log must record every executed step');
  assert.ok(early.executed < plan.steps.length, 'reaching consensus must terminate before the plan is exhausted');
  assert.match(String(seen[seen.length - 1]).toLowerCase(), /consensus|agree|check/, 'execution must stop at the consensus step');
  assert.equal(early.consensus && early.consensus.consensus, true, 'the reported consensus state must be the evaluated one');

  const exhausted = await service.runPlan(plan, async (step) =>
    /consensus/i.test(String(step.kind)) ? { answers: ['A', 'B', 'C'] } : {}
  );
  assert.equal(exhausted.executed, plan.steps.length, 'without consensus the bounded plan runs to its final decision');
  assert.equal(exhausted.consensus && exhausted.consensus.consensus, false, 'disagreement must stay reported as no consensus');

  const bigPlan = service.planCollaboration('moderate', { maxRounds: 5, maxTurnsPerRound: 5 });
  const capped = await service.runPlan(bigPlan, async () => ({}), { maxSteps: 3 });
  assert.equal(capped.executed, 3, 'maxSteps must be an enforced hard cap');
  assert.equal(capped.log.length, 3, 'the step log must not exceed the executed steps');

  const abortedController = new AbortController();
  abortedController.abort();
  const aborted = await service.runPlan(bigPlan, async () => ({}), { signal: abortedController.signal });
  assert.equal(aborted.executed, 0, 'a pre-aborted signal must prevent any step from running');

  const midController = new AbortController();
  let calls = 0;
  const midAbort = await service.runPlan(
    bigPlan,
    async () => {
      calls += 1;
      if (calls === 2) midController.abort();
      return {};
    },
    { signal: midController.signal }
  );
  assert.equal(midAbort.executed, 2, 'cancellation must be honoured between steps, not only before the run');

  let rejectedInvalidExecutor = false;
  try {
    await service.runPlan(bigPlan, null);
  } catch {
    rejectedInvalidExecutor = true;
  }
  assert.ok(rejectedInvalidExecutor, 'a non-function executor must be rejected');

  // --- (5) model-visible orchestration guidance --------------------------------------
  const assembled = await ctx.systemPrompt.assemble({});
  assertOrchestrationGuidance(assembled, assert);

  return { ok: true, entryId, role, executed: capped.executed };
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'orchestration');
  assert.ok(entryId, 'entryId must be provided by the checker');
  assert.equal(typeof runTask, 'function', 'runTask must be supplied by the host');

  const service = requireService(ctx, assert);

  // Live-session service behaviour: the same planner must run inside the real profile.
  const guidanceSectionsBefore = await ctx.systemPrompt.assemble({});
  const guidance = assertOrchestrationGuidance(guidanceSectionsBefore, assert);

  const low = service.classifyComplexity({ text: 'Routine blood pressure review for a stable hypertensive patient.' });
  assert.equal(low.complexity, 'low', 'the live service must classify a routine query as low');
  const high = service.classifyComplexity({
    text: 'A patient with multiple chronic conditions and a new differential diagnosis is discussed after trauma.',
    modality: 'video',
    optionCount: 6,
    evidenceCount: 8
  });
  assert.equal(high.complexity, 'high', 'the live service must escalate the complex multimodal query');

  const mdtPlan = service.planCollaboration('moderate', { maxRounds: 2, maxTurnsPerRound: 2 });
  assert.equal(mdtPlan.maxRounds, 2, 'live plan must honour the configured round cap');
  let consensusStepSeen = 0;
  const planRun = await service.runPlan(mdtPlan, async (step) => {
    if (/consensus/i.test(String(step.kind))) {
      consensusStepSeen += 1;
      return { answers: ['A', 'A', 'A'] };
    }
    return {};
  });
  assert.equal(consensusStepSeen, 1, 'the live executor must be invoked for the consensus step');
  assert.ok(planRun.executed < mdtPlan.steps.length, 'live run must stop early on consensus');
  assert.equal(planRun.consensus && planRun.consensus.consensus, true, 'live run must report the reached consensus');

  const prompt = 'Consult: a 60-year-old with chronic heart failure now has breathlessness and fever. Which collaboration strategy applies?';
  let captured = null;

  const result = await runTask({
    prompt,
    responses: [
      'PCP assessment: continue guideline heart-failure therapy and recheck glucose control at follow-up.',
      'Final: single-agent plan is sufficient for this review.'
    ],
    before(agent) {
      assert.ok(agent, 'the host must provide a real agent to before()');
      captured = { servicePresent: typeof ctx.reflect.get(SERVICE_KEY) === 'object' };
    },
    after(agent, { requests, events } = {}) {
      assert.ok(agent, 'the host must provide the real agent to after()');
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'the real turn must produce at least one model request');
      assert.ok(Array.isArray(events) && events.length >= 1, 'the real turn must persist session events');

      // Component effect on the task: the plugin's orchestration guidance is in the
      // model-visible body of each request, exactly once (no duplicated injection).
      for (const request of requests) {
        const text = requestText(request);
        assert.ok(text.includes(prompt.slice(0, 30)), 'the task input must be model-visible');
        assert.equal(
          countOccurrences(text, SERVICE_KEY),
          1,
          'the orchestration guidance must appear exactly once per request body, not duplicated'
        );
      }
      const firstText = requestText(requests[0]);
      assert.ok(
        /adaptive|collab|orchestr/i.test(firstText),
        'the plugin guidance must describe the adaptive collaboration capability to the model'
      );
      assert.ok(guidance.length > 0, 'orchestration guidance must exist in the live profile');

      const userEventTexts = events
        .filter((event) => event && /user\/message/i.test(String(event.type)))
        .map(eventText)
        .join('\n');
      assert.ok(userEventTexts.includes(prompt.slice(0, 30)), 'the real user turn must be persisted as user/message');

      const assistantTexts = events
        .filter((event) => event && /assistant\/message/i.test(String(event.type)))
        .map(eventText)
        .join('\n');
      assert.ok(assistantTexts.length > 0, 'the real assistant reply must be persisted as assistant/message');
      assert.ok(captured && captured.servicePresent, 'the orchestration service must be live during the real turn');
    }
  });

  assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 1, 'runTask must return real requests');
  return { ok: true, entryId, role, requests: result.requests.length };
}