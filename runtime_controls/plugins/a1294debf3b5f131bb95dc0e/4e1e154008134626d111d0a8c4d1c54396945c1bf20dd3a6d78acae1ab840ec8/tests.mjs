// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  createConsultationTool,
  TOOL,
  buildConsultationPlan,
  evaluateConsultationRound,
  parseDecision,
  extractDomainCandidates,
} from './index.mjs';

test('exports plugin identity and the model-visible orchestration tool', () => {
  assert.equal(name, 'medagents-orchestrator');
  assert.deepEqual(inject, ['agents', 'tools']);
  assert.equal(TOOL, 'medagents_consultation');
});

test('buildConsultationPlan produces five ordered stages', () => {
  const plan = buildConsultationPlan(
    { question: 'A patient with Cardiology and Neurology findings.', options: ['alpha', 'beta', 'gamma', 'delta'] },
    { questionExperts: 3, optionExperts: 2, maxAttempts: 4 },
  );
  assert.equal(plan.stages.length, 5);
  assert.deepEqual(plan.stages.map((s) => s.stage), [
    'expert-gathering',
    'analysis-proposition',
    'report-summarization',
    'collaborative-consultation',
    'decision-making',
  ]);
  assert.equal(plan.stages[0].roles.length, 5);
  assert.equal(plan.stages[3].maxAttempts, 4);
  assert.equal(plan.options.length, 4);
  assert.equal(plan.options[0].letter, 'A');
});

test('buildConsultationPlan derives question and option expert domains independently', () => {
  const question = 'Domain: Cardiology. Domain: Gastroenterology. Domain: Radiology. Domain: Surgery.';
  const plan = buildConsultationPlan({
    question,
    options: [
      { letter: 'A', text: 'Cardiology follow-up' },
      { letter: 'B', text: 'Gastroenterology review' },
      { letter: 'C', text: 'Surgery consult' },
      { letter: 'D', text: 'Radiology staging' },
    ],
  });
  const [questionRoles, optionRoles] = [
    plan.stages[0].roles.filter((role) => role.kind === 'question'),
    plan.stages[0].roles.filter((role) => role.kind === 'option'),
  ];
  assert.equal(questionRoles.length, 5);
  assert.deepEqual(questionRoles.map((role) => role.id), ['q1', 'q2', 'q3', 'q4', 'q5']);
  assert.deepEqual(questionRoles.slice(0, 3).map((role) => role.domain), ['Cardiology', 'Gastroenterology', 'Radiology']);
  assert.deepEqual(optionRoles.map((role) => role.id), ['o1', 'o2']);
  assert.deepEqual(optionRoles.map((role) => role.domain), ['Cardiology', 'Gastroenterology']);
  assert.ok(
    plan.stages[1].questionAnalyses.every((analysis) => analysis.roleId.startsWith('q')),
    'question analyses are bound to question experts',
  );
  assert.ok(
    plan.stages[1].optionAnalyses.every((analysis) => analysis.dependsOn === 'question-analyses'),
    'option analyses depend on the question analyses',
  );
});

test('buildConsultationPlan rejects empty question and empty options', () => {
  assert.throws(() => buildConsultationPlan({ question: '   ', options: ['a'] }), TypeError);
  assert.throws(() => buildConsultationPlan({ question: 'q', options: [] }), TypeError);
  assert.throws(() => buildConsultationPlan({ question: 'q' }), TypeError);
  assert.throws(() => buildConsultationPlan(null), TypeError);
});

test('buildConsultationPlan rejects invalid config values', () => {
  assert.throws(() => buildConsultationPlan({ question: 'q', options: ['a'] }, { questionExperts: 0 }), RangeError);
  assert.throws(() => buildConsultationPlan({ question: 'q', options: ['a'] }, { maxAttempts: -1 }), RangeError);
  assert.throws(() => buildConsultationPlan({ question: 'q', options: ['a'] }, { optionExperts: 1.5 }), RangeError);
});

test('extractDomainCandidates finds explicit and capitalised labels without duplicates', () => {
  const domains = extractDomainCandidates('Domain: Cardiology. Also Neurology and Cardiology again.', { maxDomains: 5 });
  assert.deepEqual(domains, ['Cardiology', 'Neurology']);
});

test('extractDomainCandidates rejects empty text and keeps marker words out', () => {
  assert.throws(() => extractDomainCandidates(''), TypeError);
  assert.deepEqual(extractDomainCandidates('Domain: Cardiology.'), ['Cardiology']);
  assert.deepEqual(extractDomainCandidates('Also Cardiology and Neurology.'), ['Cardiology', 'Neurology']);
  assert.ok(!extractDomainCandidates('Domain: Medical Field. Domain: Cardiology.').some((domain) => /^(domain|field|medical)$/i.test(domain)));
});

test('evaluateConsultationRound detects unanimity', () => {
  const result = evaluateConsultationRound([
    { roleId: 'q1', vote: 'YES' },
    { roleId: 'o1', vote: 'yes' },
  ], { attempt: 1, maxAttempts: 3 });
  assert.equal(result.unanimous, true);
  assert.equal(result.shouldRevise, false);
  assert.equal(result.exhausted, false);
  assert.deepEqual(result.dissenters, []);
});

test('evaluateConsultationRound collects dissenters and modifications', () => {
  const result = evaluateConsultationRound([
    { roleId: 'q1', vote: 'NO', modification: 'add differential' },
    { roleId: 'q2', vote: 'YES' },
    { roleId: 'o1', vote: 'NO' },
  ], { attempt: 2, maxAttempts: 5 });
  assert.equal(result.unanimous, false);
  assert.equal(result.shouldRevise, true);
  assert.deepEqual(result.dissenters, ['q1', 'o1']);
  assert.equal(result.modifications.length, 1);
  assert.equal(result.modifications[0].roleId, 'q1');
});

test('evaluateConsultationRound marks exhaustion at max attempts', () => {
  const result = evaluateConsultationRound([{ roleId: 'q1', vote: 'NO' }], { attempt: 5, maxAttempts: 5 });
  assert.equal(result.exhausted, true);
  assert.equal(result.shouldRevise, false);
});

test('evaluateConsultationRound rejects malformed votes', () => {
  assert.throws(() => evaluateConsultationRound([]), TypeError);
  assert.throws(() => evaluateConsultationRound([{ roleId: 'q1', vote: 'MAYBE' }]), TypeError);
  assert.throws(() => evaluateConsultationRound([{ roleId: 'q1', vote: 'YES' }, { roleId: 'q1', vote: 'NO' }]), /duplicate/);
  assert.throws(() => evaluateConsultationRound([{ vote: 'YES' }]), TypeError);
  assert.throws(() => evaluateConsultationRound([{ roleId: 'q1', vote: 'NO' }], { attempt: 0 }), /attempt/);
});

test('parseDecision extracts a valid option letter', () => {
  const options = [{ letter: 'A', text: 'x' }, { letter: 'B', text: 'y' }];
  assert.deepEqual(parseDecision('Option: B', options), { letter: 'B', index: 1 });
  assert.deepEqual(parseDecision('b', ['x', 'y']), { letter: 'B', index: 1 });
});

test('parseDecision rejects out-of-range or missing letters', () => {
  const options = [{ letter: 'A', text: 'x' }, { letter: 'B', text: 'y' }];
  assert.throws(() => parseDecision('Option: D', options), /not among/);
  assert.throws(() => parseDecision('no letter here', options), /does not contain/);
  assert.throws(() => parseDecision('', options), TypeError);
});

test('apply registers the service and a real tool on ctx.tools', () => {
  const provided = new Map();
  const registered = [];
  const ctx = {
    provide: (key, value) => provided.set(key, value),
    tools: { register: (tool) => registered.push(tool) },
  };
  const service = apply(ctx, { questionExperts: 2, optionExperts: 1, maxAttempts: 3 });
  assert.equal(provided.get('medagentsOrchestrator'), service);
  assert.equal(service.config.questionExperts, 2);
  const plan = service.plan({ question: 'Cardiology case', options: ['a', 'b'] });
  assert.equal(plan.stages.length, 5);
  assert.equal(registered.length, 1);
  assert.equal(registered[0].name, TOOL);
  assert.equal(registered[0].parameters.required.includes('question'), true);
});

test('consultation tool plans and evaluates real rounds', async () => {
  const tool = createConsultationTool({ questionExperts: 3, optionExperts: 2, maxAttempts: 2 });
  const args = {
    question: 'Domain: Cardiology. Domain: Gastroenterology. Domain: Radiology. Domain: Surgery.',
    options: [{ letter: 'A', text: 'Cardiology follow-up' }, { letter: 'B', text: 'Gastroenterology review' }],
    config: { questionExperts: 3, optionExperts: 2, maxAttempts: 2 },
  };

  const planned = await tool.execute(args, {});
  assert.equal(planned.tool, TOOL);
  assert.equal(planned.plan.stages.length, 5);
  assert.equal(planned.plan.config.maxAttempts, 2);
  assert.equal(planned.plan.stages[0].roles.length, 5);

  const revised = await tool.execute({
    ...args,
    votes: [
      { roleId: 'q1', vote: 'NO', modification: 'add a cardiology differential' },
      { roleId: 'o1', vote: 'YES' },
    ],
    attempt: 1,
  }, {});
  assert.equal(revised.decision.shouldRevise, true);
  assert.deepEqual(revised.decision.dissenters, ['q1']);

  const exhausted = await tool.execute({
    ...args,
    votes: [{ roleId: 'q1', vote: 'NO' }, { roleId: 'o1', vote: 'YES' }],
    attempt: 2,
  }, {});
  assert.equal(exhausted.decision.exhausted, true);
  assert.equal(exhausted.decision.shouldRevise, false);

  await assert.rejects(
    () => tool.execute({ ...args, votes: [{ roleId: 'q1', vote: 'NO' }], attempt: 3 }, {}),
    /attempt|max|exhaust|terminat/i,
  );
});

test('consultation tool result is lossless JSON through its renderer', async () => {
  const tool = createConsultationTool({ maxAttempts: 2 });
  const value = await tool.execute({
    question: 'Cardiology case',
    options: ['alpha', 'beta'],
    votes: [{ roleId: 'q1', vote: 'NO', modification: 'recheck imaging' }],
    attempt: 1,
  }, {});
  const blocks = tool.output.render({}, value);
  assert.equal(blocks.length, 1);
  const parsed = JSON.parse(blocks[0].text);
  assert.equal(parsed.plan.stages.length, 5);
  assert.equal(parsed.decision.shouldRevise, true);
  assert.equal(parsed.decision.modifications[0].modification, 'recheck imaging');
});

/**
 * Host-facing self-check. The native generated-plugin probe calls this with
 * `{}`; the independent review adds `{ entryId, role }`. Both must pass, so
 * the host-supplied fields are validated only when present.
 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  if (role !== undefined) {
    assert.equal(role, 'orchestration', 'this entry declares the orchestration role');
  }
  if (entryId !== undefined) {
    assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be supplied by the host check');
  }

  const service = ctx.reflect && typeof ctx.reflect.get === 'function'
    ? ctx.reflect.get('medagentsOrchestrator')
    : ctx.medagentsOrchestrator;
  assert.ok(service, 'medagentsOrchestrator service must be provided by the plugin');
  assert.equal(service.name, 'medagents-orchestrator');
  assert.equal(service.config.questionExperts, 5);
  assert.equal(service.config.optionExperts, 2);
  assert.equal(service.config.maxAttempts, 5);

  const plan = service.plan({
    question: 'Domain: Cardiology. Domain: Gastroenterology. Domain: Radiology.',
    options: ['alpha', 'beta', 'gamma', 'delta'],
  });
  assert.equal(plan.stages.length, 5);
  assert.equal(plan.stages[0].stage, 'expert-gathering');
  assert.equal(plan.stages[4].stage, 'decision-making');
  assert.equal(plan.stages[0].roles.length, service.config.questionExperts + service.config.optionExperts);
  assert.deepEqual(
    plan.stages[0].roles.filter((entry) => entry.kind === 'question').slice(0, 3).map((entry) => entry.domain),
    ['Cardiology', 'Gastroenterology', 'Radiology'],
  );

  const unanimous = service.evaluateRound([
    { roleId: 'q1', vote: 'YES' },
    { roleId: 'o1', vote: 'YES' },
  ], { attempt: 1, maxAttempts: 2 });
  assert.equal(unanimous.unanimous, true);
  assert.equal(unanimous.shouldRevise, false);

  const contested = service.evaluateRound([
    { roleId: 'q1', vote: 'NO', modification: 'reconsider differential' },
    { roleId: 'o1', vote: 'YES' },
  ], { attempt: 1, maxAttempts: 2 });
  assert.equal(contested.unanimous, false);
  assert.equal(contested.shouldRevise, true);
  assert.deepEqual(contested.dissenters, ['q1']);

  const atBound = service.evaluateRound([
    { roleId: 'q1', vote: 'NO' },
    { roleId: 'o1', vote: 'YES' },
  ], { attempt: 2, maxAttempts: 2 });
  assert.equal(atBound.exhausted, true);
  assert.equal(atBound.shouldRevise, false);

  assert.throws(() => service.plan({ question: '', options: ['a'] }), TypeError);
  assert.throws(() => service.evaluateRound([{ roleId: 'q1', vote: 'MAYBE' }]), TypeError);

  const decision = service.parseDecision('Option: C', plan.options);
  assert.equal(decision.letter, 'C');
  assert.throws(() => service.parseDecision('Option: Z', plan.options), /not among/);

  // The driving entry is what makes this an orchestration plugin rather than
  // an unused library: assert it is model-visible and that executing it moves
  // the consultation loop forward.
  const tool = ctx.tools && typeof ctx.tools.get === 'function' ? ctx.tools.get(TOOL) : undefined;
  assert.ok(tool, `${TOOL} must be registered as a model-visible tool`);
  assert.equal(tool.name, TOOL);
  assert.equal(tool.parameters.properties.question.type, 'string');
  assert.equal(tool.parameters.properties.options.type, 'array');
  assert.equal(tool.parameters.properties.votes.type, 'array');

  const planned = await tool.execute({
    question: 'Domain: Cardiology. Domain: Gastroenterology.',
    options: ['alpha', 'beta'],
    config: { questionExperts: 3, optionExperts: 2, maxAttempts: 2 },
  }, {});
  assert.equal(planned.plan.stages.length, 5);
  assert.equal(planned.plan.config.maxAttempts, 2);

  const revised = await tool.execute({
    question: 'Domain: Cardiology.',
    options: ['alpha', 'beta'],
    config: { questionExperts: 3, optionExperts: 2, maxAttempts: 2 },
    votes: [{ roleId: 'q1', vote: 'NO' }, { roleId: 'o1', vote: 'YES' }],
    attempt: 1,
  }, {});
  assert.equal(revised.decision.shouldRevise, true);

  await assert.rejects(
    () => tool.execute({
      question: 'Domain: Cardiology.',
      options: ['alpha', 'beta'],
      config: { maxAttempts: 2 },
      votes: [{ roleId: 'q1', vote: 'NO' }],
      attempt: 3,
    }, {}),
    /attempt|max|exhaust|terminat/i,
  );
}