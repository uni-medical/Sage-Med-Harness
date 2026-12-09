// LOCKED: false
/**
 * Frozen independent acceptance for the MedAgents orchestration entry.
 *
 * Paper basis (MedAgents, ACL 2024 Findings, §2.1–2.5 + Algorithm 1): expert
 * gathering (m question domains, n option domains), per-domain analysis,
 * report summarisation, a bounded collaborative consultation that revises the
 * report until every voter says YES or the maximum attempt count t is reached,
 * and a decision stage. The consultation loop therefore decides revision,
 * retry and termination, so it cannot be accepted as an uncalled service.
 *
 * Integration contract defined by this review (the old implementation has no
 * driving entry at all): the plugin must register the model-visible tool
 * `medagents_consultation`. Input:
 *   {question: string, options: Array<string|{letter,text}>,
 *    config?: {questionExperts?: int, optionExperts?: int, maxAttempts?: int},
 *    votes?: Array<{roleId: string, vote: 'YES'|'NO', modification?: string}>,
 *    attempt?: int}
 * Output (lossless JSON): a plan object whose `stages` is the five-stage plan
 * and whose config/consultation stage carries the effective `maxAttempts`,
 * plus, when votes are supplied, a decision object with
 * {attempt, unanimous, exhausted, shouldRevise, dissenters, modifications}
 * identical to the service's evaluateRound. Calls beyond maxAttempts must be
 * refused (tool error) or report exhausted=true and shouldRevise=false.
 *
 * The checks call only the installed real service/tool. No source import, no
 * fake ctx, no external model.
 */

const SERVICE = 'medagentsOrchestrator';
const TOOL = 'medagents_consultation';

const STAGE_NAMES = [
  'expert-gathering',
  'analysis-proposition',
  'report-summarization',
  'collaborative-consultation',
  'decision-making',
];

const QUESTION =
  'Domain: Cardiology. Domain: Gastroenterology. Domain: Radiology. Domain: Surgery. ' +
  'A 66-year-old man with a history of myocardial infarction and recurrent gastric ulcers ' +
  'has persistent cough and chest pain; CT suggests a lung tumour.';

const OPTIONS = [
  { letter: 'A', text: 'Cardiology follow-up' },
  { letter: 'B', text: 'Gastroenterology review' },
  { letter: 'C', text: 'Surgery consult' },
  { letter: 'D', text: 'Radiology staging' },
];

const VOTES_ROUND_1 = [
  { roleId: 'q1', vote: 'NO', modification: 'add a cardiology differential' },
  { roleId: 'o1', vote: 'YES' },
];

const VOTES_ROUND_2 = [
  { roleId: 'q1', vote: 'NO' },
  { roleId: 'o1', vote: 'YES' },
];

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => (typeof block === 'string' ? block : block && block.type === 'text' ? block.text : ''))
    .filter((text) => typeof text === 'string')
    .join('\n');
}

function parseJsonText(text) {
  if (typeof text !== 'string') return undefined;
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

function toolValue(message) {
  return parseJsonText(contentText(message && message.content));
}

function collect(node, key, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collect(item, key, out);
    return out;
  }
  for (const [name, value] of Object.entries(node)) {
    if (name === key) out.push(value);
    collect(value, key, out);
  }
  return out;
}

function stageNamesFrom(value) {
  const arrays = collect(value, 'stages');
  for (const candidate of arrays) {
    if (
      Array.isArray(candidate) &&
      candidate.length === 5 &&
      candidate.every((stage) => stage && typeof stage === 'object' && typeof stage.stage === 'string')
    ) {
      return candidate.map((stage) => stage.stage);
    }
  }
  return undefined;
}

function decisionObjects(value) {
  const found = [];
  (function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (
      typeof node.attempt === 'number' &&
      typeof node.shouldRevise === 'boolean' &&
      typeof node.exhausted === 'boolean'
    ) {
      found.push(node);
    }
    for (const child of Object.values(node)) walk(child);
  })(value);
  return found;
}

function realService(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'the check needs the real installed DSH context');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get is the service lookup API');
  let service;
  try {
    service = ctx.reflect.get(SERVICE);
  } catch (error) {
    assert.fail(`service ${SERVICE} is not registered: ${String(error)}`);
  }
  assert.ok(service && typeof service === 'object', `service ${SERVICE} must be registered by the installed plugin`);
  return service;
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'orchestration', 'this entry declares the orchestration role');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be supplied by the host check');

  const service = realService(ctx, assert);
  assert.equal(service.name, 'medagents-orchestrator', 'the registered service must keep its declared name');

  // Configured thresholds: the paper's implementation settings (m=5, n=2, t=5).
  const config = service.config;
  assert.ok(config && typeof config === 'object', 'the service must expose its validated configuration');
  assert.equal(config.questionExperts, 5, 'default question experts m must be 5 (MedAgents setting)');
  assert.equal(config.optionExperts, 2, 'default option experts n must be 2 (MedAgents setting)');
  assert.equal(config.maxAttempts, 5, 'default consultation attempts t must be 5 (MedAgents setting)');

  const plan = service.plan({ question: QUESTION, options: OPTIONS });
  assert.deepEqual(plan.stages.map((stage) => stage.stage), STAGE_NAMES, 'the plan must contain the five ordered MedAgents stages');
  assert.deepEqual(plan.stages.map((stage) => stage.order), [1, 2, 3, 4, 5], 'stage order must be stable');
  assert.equal(plan.options.length, 4, 'all supplied options must survive planning');
  assert.deepEqual(plan.options.map((option) => option.letter), ['A', 'B', 'C', 'D'], 'explicit option letters must be preserved');

  // Stage 1: expert gathering is driven by m and n.
  const gathering = plan.stages[0];
  assert.equal(gathering.parallel, true, 'expert gathering fans out');
  assert.equal(gathering.roles.length, config.questionExperts + config.optionExperts, 'role count must equal m + n');
  const questionRoles = gathering.roles.filter((entry) => entry.kind === 'question');
  const optionRoles = gathering.roles.filter((entry) => entry.kind === 'option');
  assert.equal(questionRoles.length, config.questionExperts, 'question roles must equal m');
  assert.equal(optionRoles.length, config.optionExperts, 'option roles must equal n');
  assert.deepEqual(questionRoles.map((entry) => entry.id), ['q1', 'q2', 'q3', 'q4', 'q5'], 'question role ids must be stable');
  assert.deepEqual(optionRoles.map((entry) => entry.id), ['o1', 'o2'], 'option role ids must be stable');
  assert.deepEqual(
    questionRoles.slice(0, 3).map((entry) => entry.domain),
    ['Cardiology', 'Gastroenterology', 'Radiology'],
    'question domains must be extracted from the question text in order',
  );
  assert.deepEqual(
    optionRoles.map((entry) => entry.domain),
    ['Cardiology', 'Gastroenterology'],
    'option domains must be extracted from the option text, independently of the question',
  );

  // Stage 2: per-domain analyses, option analyses depend on the question analyses.
  const analysis = plan.stages[1];
  assert.equal(analysis.questionAnalyses.length, config.questionExperts, 'one question analysis per question expert');
  assert.equal(analysis.optionAnalyses.length, config.optionExperts, 'one option analysis per option expert');
  assert.ok(
    analysis.optionAnalyses.every((entry) => entry.dependsOn === 'question-analyses'),
    'option analyses must depend on the question analyses (paper eq. 3)',
  );

  // Stage 3: report summarisation consumes both analysis sets.
  const summarisation = plan.stages[2];
  assert.equal(summarisation.role, 'report-assistant', 'report summarisation stage role');
  assert.deepEqual(
    [...summarisation.inputs],
    ['question-analyses', 'option-analyses'],
    'summarisation must consume both analysis sets (paper eq. 4)',
  );

  // Stage 4: bounded consultation.
  const consultation = plan.stages[3];
  assert.equal(consultation.maxAttempts, config.maxAttempts, 'consultation bound must come from configuration t');
  assert.equal(consultation.voters.length, config.questionExperts + config.optionExperts, 'every expert votes');
  assert.equal(
    consultation.stopWhen,
    'all-voters-yes-or-max-attempts',
    'consultation must stop on unanimity or the attempt bound (Algorithm 1)',
  );

  // Stage 5: decision uses the final report.
  const decision = plan.stages[4];
  assert.equal(decision.role, 'decision-maker', 'decision-making stage role');
  assert.equal(decision.outputFormat, 'option-letter', 'decision stage must emit an option letter');
  assert.ok(decision.inputs.includes('final-report'), 'decision must consume the unanimous final report');

  // Deterministic plan content; only the plan id varies.
  const secondPlan = service.plan({ question: QUESTION, options: OPTIONS });
  assert.deepEqual(
    secondPlan.stages.map((stage) => stage.stage),
    plan.stages.map((stage) => stage.stage),
    'identical input must produce identical stage structure',
  );
  assert.notEqual(secondPlan.planId, plan.planId, 'each plan must get a fresh plan id');

  // String options are normalised to letters.
  const normalised = service.plan({ question: 'Domain: Cardiology. Chest pain.', options: ['alpha', 'beta'] });
  assert.deepEqual(
    normalised.options.map((option) => ({ letter: option.letter, text: option.text })),
    [{ letter: 'A', text: 'alpha' }, { letter: 'B', text: 'beta' }],
    'string options must receive deterministic letters',
  );

  // Algorithm 1: vote evaluation decides revision vs. termination.
  const unanimous = service.evaluateRound(
    [{ roleId: 'q1', vote: 'YES' }, { roleId: 'o1', vote: 'yes' }],
    { attempt: 1, maxAttempts: 2 },
  );
  assert.equal(unanimous.unanimous, true, 'all-YES votes are unanimous');
  assert.equal(unanimous.exhausted, false, 'unanimity is not exhaustion');
  assert.equal(unanimous.shouldRevise, false, 'a unanimous report needs no revision');
  assert.deepEqual(unanimous.dissenters, [], 'unanimous round has no dissenters');
  assert.deepEqual(unanimous.modifications, [], 'unanimous round has no modifications');

  const dissent = service.evaluateRound(VOTES_ROUND_1, { attempt: 1, maxAttempts: 2 });
  assert.equal(dissent.unanimous, false, 'a NO vote is not unanimous');
  assert.equal(dissent.exhausted, false, 'attempt 1 of 2 is not exhausted');
  assert.equal(dissent.shouldRevise, true, 'dissent before the bound must trigger revision');
  assert.deepEqual(dissent.dissenters, ['q1'], 'the dissenting expert must be named');
  assert.equal(dissent.modifications.length, 1, 'dissent with advice must be collected');
  assert.equal(dissent.modifications[0].roleId, 'q1', 'modification must keep its author');
  assert.equal(dissent.modifications[0].modification, 'add a cardiology differential', 'modification text must be trimmed but preserved');

  const atBound = service.evaluateRound(VOTES_ROUND_2, { attempt: 2, maxAttempts: 2 });
  assert.equal(atBound.unanimous, false, 'dissent at the bound is still not unanimous');
  assert.equal(atBound.exhausted, true, 'reaching t must terminate the consultation');
  assert.equal(atBound.shouldRevise, false, 'no revision is allowed after reaching t');

  const beforeBound = service.evaluateRound(VOTES_ROUND_2, { attempt: 2, maxAttempts: 4 });
  assert.equal(beforeBound.exhausted, false, 'attempt 2 of 4 must not be exhausted');
  assert.equal(beforeBound.shouldRevise, true, 'dissent before t must keep the loop alive');

  const unanimousAtBound = service.evaluateRound([{ roleId: 'q1', vote: 'YES' }], { attempt: 2, maxAttempts: 2 });
  assert.equal(unanimousAtBound.unanimous, true, 'unanimity at t is still consensus');
  assert.equal(unanimousAtBound.exhausted, false, 'unanimity wins over the attempt bound');

  const emptyModification = service.evaluateRound(
    [{ roleId: 'q1', vote: 'NO' }, { roleId: 'o1', vote: 'NO', modification: '   ' }],
    { attempt: 1, maxAttempts: 3 },
  );
  assert.deepEqual(emptyModification.dissenters, ['q1', 'o1'], 'all NO voters are dissenters');
  assert.deepEqual(emptyModification.modifications, [], 'blank modifications must not be recorded');

  // Counterexamples for the vote contract.
  assert.throws(() => service.evaluateRound([], { attempt: 1, maxAttempts: 2 }), /non-empty array/, 'empty vote list is invalid');
  assert.throws(
    () => service.evaluateRound([{ roleId: 'q1', vote: 'MAYBE' }], { attempt: 1, maxAttempts: 2 }),
    /YES or NO/,
    'unknown votes are invalid',
  );
  assert.throws(
    () => service.evaluateRound([{ roleId: 'q1', vote: 'YES' }, { roleId: 'q1', vote: 'NO' }], { attempt: 1, maxAttempts: 2 }),
    /duplicate/,
    'one vote per expert is enforced',
  );
  assert.throws(() => service.evaluateRound([{ vote: 'YES' }], { attempt: 1, maxAttempts: 2 }), /roleId/, 'vote author is required');
  assert.throws(
    () => service.evaluateRound([{ roleId: 'q1', vote: 'NO' }], { attempt: 0, maxAttempts: 2 }),
    /attempt/,
    'attempt numbers are validated',
  );

  // Decision parsing against the real option set.
  assert.deepEqual(service.parseDecision('Option: C', plan.options), { letter: 'C', index: 2 }, 'valid decision letters parse');
  assert.deepEqual(service.parseDecision(' b ', plan.options), { letter: 'B', index: 1 }, 'decision letters are case-insensitive');
  assert.throws(() => service.parseDecision('Option: E', plan.options), /not among/, 'letters outside the option set are rejected');
  assert.throws(() => service.parseDecision('no letter here', plan.options), /does not contain/, 'output without a letter is rejected');
  assert.throws(() => service.parseDecision('', plan.options), /non-empty/, 'empty decision output is rejected');

  // Input validation: planning cannot silently accept malformed tasks.
  assert.throws(() => service.plan({ question: '   ', options: ['a'] }), /non-empty/, 'blank question is invalid');
  assert.throws(() => service.plan({ question: 'q', options: [] }), /non-empty array/, 'empty options are invalid');
  assert.throws(() => service.plan({ question: 'q' }), /non-empty array/, 'missing options are invalid');
  assert.throws(() => service.plan(null), /input must be an object/, 'non-object input is invalid');

  // Expert gathering must yield medical domains, not lexical noise. This is the
  // last assertion group on purpose: the current implementation leaks the marker
  // word "Domain" into a question role and merges "Also Neurology".
  const questionDomains = questionRoles.map((entry) => entry.domain);
  assert.ok(
    !questionDomains.some((domain) =>
      /^(domain|field|specialty|speciality|question|questions|option|options|medical|also)$/i.test(String(domain)),
    ),
    'expert-gathering must not use generic or marker words as question domains: ' + JSON.stringify(questionDomains),
  );
  assert.deepEqual(
    service.extractDomainCandidates('Domain: Cardiology. Also Neurology and Cardiology again.'),
    ['Cardiology', 'Neurology'],
    'domain extraction must drop the "Domain:" marker, split "Also Neurology" and deduplicate',
  );
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'orchestration', 'this entry declares the orchestration role');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be supplied by the host check');
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper');

  const service = realService(ctx, assert);
  const baseline = service.plan({ question: QUESTION, options: OPTIONS });
  assert.deepEqual(
    baseline.stages.map((stage) => stage.stage),
    STAGE_NAMES,
    'the installed service still produces the five-stage plan',
  );
  const expectedRound1 = service.evaluateRound(VOTES_ROUND_1, { attempt: 1, maxAttempts: 2 });
  assert.equal(expectedRound1.shouldRevise, true, 'the service independently decides to revise round 1');

  const planArguments = {
    question: QUESTION,
    options: OPTIONS,
    config: { questionExperts: 3, optionExperts: 2, maxAttempts: 2 },
  };

  let visible;
  const first = await runTask({
    prompt:
      `为下面的临床问题生成 MedAgents 多角色会诊计划，必须调用 ${TOOL}，` +
      `并使用 3 个问题专家、2 个选项专家和最多 2 次会诊尝试。\n${QUESTION}`,
    responses: [{ tool: TOOL, arguments: planArguments }, '会诊计划已生成。'],
    before: (agent) => {
      const definition = ctx.tools.get(TOOL, agent);
      assert.ok(
        definition,
        `model-visible driving entry ${TOOL} is missing: the plugin registered only an uncalled service, ` +
          'so its stage plan and retry/termination decisions cannot drive a DSH turn',
      );
      visible = ctx.tools.definitions(agent).find((candidate) => candidate.name === TOOL);
      assert.ok(visible, `${TOOL} must be visible in ctx.tools.definitions(agent)`);
      const parameters = definition.parameters || {};
      const properties = parameters.properties || {};
      assert.equal(properties.question && properties.question.type, 'string', `${TOOL}.question must be a string`);
      assert.equal(properties.options && properties.options.type, 'array', `${TOOL}.options must be an array`);
      assert.equal(properties.config && properties.config.type, 'object', `${TOOL}.config must be an object`);
      assert.equal(properties.votes && properties.votes.type, 'array', `${TOOL}.votes must be an array`);
      assert.ok(
        properties.attempt && ['integer', 'number'].includes(properties.attempt.type),
        `${TOOL}.attempt must be numeric`,
      );
      const required = parameters.required || [];
      assert.ok(required.includes('question') && required.includes('options'), `${TOOL} must require question and options`);
    },
  });

  assert.equal(first.requests.length, 2, 'the plan turn must make exactly two model requests (tool call, then final text)');
  assert.ok(
    first.requests[0].tools.some((tool) => tool.name === TOOL),
    `${TOOL} must be model-visible in the first real request`,
  );
  const planCall = first.events.find((event) => event.type === 'tool/call' && event.data && event.data.name === TOOL);
  assert.ok(planCall, 'the Agent turn must dispatch a real call to ' + TOOL);
  assert.deepEqual(
    JSON.parse(planCall.data.arguments),
    planArguments,
    'the tool call must carry the declared task, options and thresholds',
  );
  const planResultEvent = first.events.find(
    (event) =>
      event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === planCall.data.callId,
  );
  assert.ok(planResultEvent, 'the plan tool call must settle with a real tool/result event');
  assert.notEqual(planResultEvent.data.message.isError, true, 'the plan tool call must succeed');
  const planValue = toolValue(planResultEvent.data.message);
  assert.ok(planValue, 'the tool must return lossless JSON: ' + contentText(planResultEvent.data.message).slice(0, 500));
  assert.deepEqual(
    stageNamesFrom(planValue),
    baseline.stages.map((stage) => stage.stage),
    'the tool result must expose the five-stage plan produced by the plugin',
  );
  assert.ok(
    collect(planValue, 'maxAttempts').includes(2),
    'the per-task maxAttempts=2 must drive the plan bound: ' + JSON.stringify(collect(planValue, 'maxAttempts')),
  );
  const expertRoleArrays = collect(planValue, 'roles').filter(
    (value) => Array.isArray(value) && value.length === 5 && value.every((entry) => entry && typeof entry.domain === 'string'),
  );
  assert.ok(expertRoleArrays.length > 0, 'the plan result must expose the 3+2 expert roles derived from config');
  const planToolMessage = first.requests[1].messages.find(
    (message) => message.role === 'tool' && message.toolCallId === planCall.data.callId,
  );
  assert.ok(planToolMessage, 'the plugin decision must travel back into the next model request');
  assert.match(
    contentText(planToolMessage.content),
    /collaborative-consultation/,
    'the next model request must carry the consultation stage from the plugin result',
  );

  const consultArguments1 = {
    question: QUESTION,
    options: OPTIONS,
    config: { questionExperts: 3, optionExperts: 2, maxAttempts: 2 },
    votes: VOTES_ROUND_1,
    attempt: 1,
  };
  const consultArguments2 = {
    question: QUESTION,
    options: OPTIONS,
    config: { questionExperts: 3, optionExperts: 2, maxAttempts: 2 },
    votes: VOTES_ROUND_2,
    attempt: 2,
  };
  const consultArguments3 = {
    question: QUESTION,
    options: OPTIONS,
    config: { questionExperts: 3, optionExperts: 2, maxAttempts: 2 },
    votes: VOTES_ROUND_2,
    attempt: 3,
  };

  const second = await runTask({
    prompt:
      `继续 MedAgents 协作会诊：第 1 轮一名专家反对，第 2 轮仍反对；` +
      `每轮必须调用 ${TOOL} 让插件判定是否修订/终止，然后再尝试第 3 轮。`,
    responses: [
      { tool: TOOL, arguments: consultArguments1 },
      { tool: TOOL, arguments: consultArguments2 },
      { tool: TOOL, arguments: consultArguments3 },
      '会诊已达到最大尝试次数并终止。',
    ],
  });

  assert.equal(second.requests.length, 4, 'the consultation turn must make four real model requests');
  const consultCalls = second.events.filter((event) => event.type === 'tool/call' && event.data && event.data.name === TOOL);
  assert.equal(consultCalls.length, 3, 'the Agent turn must dispatch three real consultation decisions');
  const consultResults = consultCalls.map((call) =>
    second.events.find(
      (event) =>
        event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === call.data.callId,
    ),
  );
  assert.ok(consultResults.every(Boolean), 'every consultation tool call must settle');

  assert.notEqual(consultResults[0].data.message.isError, true, 'round 1 evaluation must succeed');
  const round1Value = toolValue(consultResults[0].data.message);
  const round1 = decisionObjects(round1Value).find((entry) => entry.attempt === 1);
  assert.ok(round1, 'round 1 must return the evaluateRound decision: ' + JSON.stringify(round1Value).slice(0, 800));
  assert.equal(round1.unanimous, false, 'round 1 has a dissenter');
  assert.equal(round1.shouldRevise, expectedRound1.shouldRevise, 'round 1 must follow the service decision to revise');
  assert.equal(round1.exhausted, false, 'round 1 is below the bound');
  assert.deepEqual([...round1.dissenters], ['q1'], 'round 1 must name the dissenting expert');
  assert.deepEqual(
    [...round1.modifications].map((entry) => ({ roleId: entry.roleId, modification: entry.modification })),
    [{ roleId: 'q1', modification: 'add a cardiology differential' }],
    'round 1 must carry the modification advice',
  );

  assert.notEqual(consultResults[1].data.message.isError, true, 'round 2 evaluation must succeed');
  const round2Value = toolValue(consultResults[1].data.message);
  const round2 = decisionObjects(round2Value).find((entry) => entry.attempt === 2);
  assert.ok(round2, 'round 2 must return the bound decision: ' + JSON.stringify(round2Value).slice(0, 800));
  assert.equal(round2.exhausted, true, 'dissent at t must terminate the consultation');
  assert.equal(round2.shouldRevise, false, 'no further revision is allowed at t');

  // Enforcement: a call beyond maxAttempts must be refused or reported exhausted.
  const beyondMessage = consultResults[2].data.message;
  if (beyondMessage.isError === true) {
    assert.match(
      contentText(beyondMessage.content),
      /attempt|max|exhaust|terminat|会诊|终止|超过/i,
      'the refusal beyond t must explain the attempt bound: ' + contentText(beyondMessage.content).slice(0, 500),
    );
  } else {
    const beyondDecision = decisionObjects(toolValue(beyondMessage)).find((entry) => entry.attempt === 3);
    assert.ok(beyondDecision, 'a beyond-bound call must still return a decision');
    assert.equal(beyondDecision.exhausted, true, 'a beyond-bound call must report exhausted');
    assert.equal(beyondDecision.shouldRevise, false, 'a beyond-bound call must not allow revision');
  }
}