// LOCKED: false
/**
 * Independent acceptance check for the DrugHarness contextMemory entry.
 *
 * The entry declares a context-memory extension service plus one static
 * system-prompt section and one dynamic prompt context. It must NOT replace the
 * agent loop. These checks exercise the real registered service and the real
 * DSH prompt assembler, and verify that state changes re-render the context that
 * an actual agent turn sends to the model.
 */

const SERVICE_NAME = 'drugharnessContextMemoryService';
const SECTION_NAME = 'drugharnessContextMemory:experience';
const CONTEXT_NAME = 'drugharnessContextMemory:state';

function makeMarker(tag) {
  return `${tag}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function occurrences(text, needle) {
  if (typeof text !== 'string' || typeof needle !== 'string' || needle === '') return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = text.indexOf(needle, from);
    if (at === -1) return count;
    count += 1;
    from = at + needle.length;
  }
}

/** Collect only text blocks from one request's messages[].content. */
function visibleText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  const parts = [];
  const pushBlock = (block) => {
    if (typeof block === 'string') {
      parts.push(block);
      return;
    }
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  };
  for (const message of messages) {
    const content = message?.content;
    if (typeof content === 'string') {
      parts.push(content);
      continue;
    }
    if (Array.isArray(content)) {
      for (const block of content) pushBlock(block);
      continue;
    }
    if (content && typeof content === 'object') pushBlock(content);
  }
  return parts.join('\n');
}

function assembleMemory(ctx) {
  return ctx.systemPrompt.assemble({}).then((assembly) => {
    const sections = (Array.isArray(assembly.sections) ? assembly.sections : []).filter(
      (section) => section.name === SECTION_NAME,
    );
    const contexts = (Array.isArray(assembly.contexts) ? assembly.contexts : []).filter(
      (context) => context.name === CONTEXT_NAME,
    );
    return {
      assembly,
      sectionCount: sections.length,
      contextCount: contexts.length,
      sectionText: sections.map((section) => section.text).join('\n'),
      contextText: contexts.map((context) => context.text).join('\n'),
    };
  });
}

function countKinds(trace) {
  const counts = { observation: 0, interpretation: 0, evaluation: 0 };
  for (const entry of Array.isArray(trace) ? trace : []) {
    if (entry && Object.prototype.hasOwnProperty.call(counts, entry.kind)) counts[entry.kind] += 1;
  }
  return counts;
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'contextMemory', 'this entry must be reviewed in the contextMemory role');
  assert.ok(entryId, 'the check must be bound to an entry id');
  assert.ok(ctx && typeof ctx.systemPrompt?.assemble === 'function', 'real DSH systemPrompt service is required');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'real DSH service reflection is required');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(
    service && typeof service === 'object',
    `the loaded entry must publish the real service ${SERVICE_NAME} (plugin load/registration failed otherwise)`,
  );
  for (const method of [
    'recordExperience',
    'getExperience',
    'listExperiences',
    'summarize',
    'publishSkill',
    'getSkillVersion',
    'listSkillVersions',
    'bindSkillVersion',
    'boundSkillVersion',
    'updateVisibleState',
    'assessBoundSkill',
    'snapshot',
  ]) {
    assert.equal(typeof service[method], 'function', `service.${method} must be callable`);
  }

  // Baseline: the entry contributes exactly one prefixed section and one dynamic context.
  const initial = await assembleMemory(ctx);
  assert.equal(initial.sectionCount, 1, 'exactly one prefixed experience section is registered');
  assert.equal(initial.contextCount, 1, 'exactly one prefixed dynamic state context is registered');
  assert.match(initial.sectionText, /observation/, 'policy section distinguishes observation evidence');
  assert.match(initial.sectionText, /interpretation/, 'policy section distinguishes executor interpretation');
  assert.match(initial.sectionText, /evaluation/, 'policy section distinguishes post-hoc evaluation');
  assert.match(initial.contextText, /Experiences recorded:/, 'dynamic context renders the ledger');
  const initialContextText = initial.contextText;

  // Ledger: ordered evidence kinds, with independent counting of the four kinds.
  const expObjective = makeMarker('EXP-OBJ');
  const expId = service.recordExperience({
    objective: expObjective,
    constraints: ['keep scaffold', 'valid SMILES'],
    publicInputs: { smiles: 'CCO', target: 'CXCR2' },
    trace: [
      { kind: 'observation', action: 'run rdkit', content: { qed: 0.42 } },
      { kind: 'observation', action: 'dock', content: { score: -7.1 } },
      { kind: 'interpretation', action: 'judge candidates', content: 'promising but low diversity' },
      { kind: 'evaluation', action: 'score deliverable', content: { gain: 0.1 } },
    ],
    deliverable: { smiles: 'CCCO' },
    feedback: { success: true, gain: 0.1 },
  });
  assert.equal(typeof expId, 'string', 'recordExperience returns the stored record id');
  assert.ok(expId.length > 0, 'record id is non-empty');

  const stored = service.getExperience(expId);
  assert.equal(stored.objective, expObjective, 'stored ledger entry keeps its objective');
  assert.deepEqual(
    stored.trace.map((entry) => entry.kind),
    ['observation', 'observation', 'interpretation', 'evaluation'],
    'trace order and evidence tags are preserved without conflation',
  );
  const independentCounts = countKinds(stored.trace);
  assert.deepEqual(independentCounts, { observation: 2, interpretation: 1, evaluation: 1 });
  const summary = service.summarize(expId);
  assert.equal(summary.steps, 4, 'summary counts the four trace steps');
  assert.deepEqual(summary.counts, independentCounts, 'summary evidence counts match the actual trace');

  // Versioned skills: v1 and v2 under one name, distinct bodies and conditions.
  const skillName = makeMarker('skill');
  const bodyV1 = makeMarker('BODY-V1');
  const bodyV2 = makeMarker('BODY-V2');
  const actionV1 = makeMarker('ACTION-V1');
  const actionV2 = makeMarker('ACTION-V2');
  const v1 = service.publishSkill({
    name: skillName,
    description: `${skillName}-desc-v1`,
    body: bodyV1,
    conditions: [
      { key: 'propsMet', op: 'eq', value: true },
      { key: 'diversity', op: 'lt', value: 0.3 },
    ],
    recommendedAction: actionV1,
    limits: ['only after required properties are met'],
    resources: ['ref:R1'],
  });
  const v2 = service.publishSkill({
    name: skillName,
    description: `${skillName}-desc-v2`,
    body: bodyV2,
    conditions: [{ key: 'diversity', op: 'gte', value: 0.5 }],
    recommendedAction: actionV2,
    limits: ['only for broad structural exploration'],
    resources: ['ref:R2'],
  });
  assert.notEqual(v1, v2, 'each published revision gets a distinct immutable version id');
  assert.deepEqual(service.listSkillVersions(skillName), [v1, v2], 'library keeps both ordered revisions');
  assert.equal(service.getSkillVersion(v1).skill.body, bodyV1, 'v1 body is addressable by its frozen id');
  assert.equal(service.getSkillVersion(v2).skill.body, bodyV2, 'v2 body is addressable by its frozen id');

  service.bindSkillVersion(v1);
  assert.equal(service.boundSkillVersion(), v1, 'the task explicitly binds one skill version');
  assert.equal(service.getSkillVersion(v1).skill.body, bodyV1, 'binding does not mutate the stored revision');
  assert.equal(service.snapshot().boundSkillVersionId, v1, 'snapshot exposes the frozen binding');

  // Supported: recommendation surfaces, and the assembled prompt shows it.
  service.updateVisibleState({ propsMet: true, diversity: 0.1 });
  const supported = service.assessBoundSkill();
  assert.equal(supported.overall, 'supported', 'declared conditions hold in visible state');
  assert.equal(supported.recommendedAction, actionV1, 'supported assessment surfaces the recommended action');
  assert.equal(supported.needsMoreInformation, false, 'supported assessment needs no more information');

  const supportedPrompt = await assembleMemory(ctx);
  assert.ok(
    supportedPrompt.contextText !== initialContextText,
    'dynamic context re-renders after recording an experience and binding a version',
  );
  assert.equal(occurrences(supportedPrompt.contextText, expObjective), 1, 'new experience appears once in the assembled context');
  assert.equal(
    occurrences(supportedPrompt.contextText, 'steps=4, obs=2, interp=1, eval=1, deliverable=true, feedback=true'),
    1,
    'assembled context reports the actual evidence counts',
  );
  assert.equal(occurrences(supportedPrompt.contextText, v1), 1, 'the bound version id appears once in the assembled context');
  assert.ok(supportedPrompt.contextText.includes(bodyV1), 'the bound skill body is visible to the model');
  assert.ok(
    !supportedPrompt.contextText.includes(bodyV2),
    'an unbound newer revision body must not leak into the frozen task guidance',
  );
  assert.equal(
    occurrences(supportedPrompt.contextText, `recommendation applies: ${actionV1}`),
    1,
    'supported assessment surfaces the recommended action in the model-visible prompt',
  );
  assert.equal(occurrences(supportedPrompt.contextText, 'Condition assessment: supported'), 1);

  // Contradicted: marks the skill not applicable and does not surface the recommendation.
  service.updateVisibleState({ diversity: 0.9 });
  const contradicted = service.assessBoundSkill();
  assert.equal(contradicted.overall, 'contradicted', 'a failing condition contradicts the skill');
  assert.equal(contradicted.recommendedAction, null, 'contradicted skill is not applicable');
  assert.equal(contradicted.needsMoreInformation, false);
  const contradictedPrompt = await assembleMemory(ctx);
  assert.equal(occurrences(contradictedPrompt.contextText, 'Condition assessment: contradicted'), 1);
  assert.ok(
    contradictedPrompt.contextText.includes('recommendation does not apply'),
    'contradicted assessment tells the executor to use other grounds for action',
  );
  assert.equal(
    occurrences(contradictedPrompt.contextText, `recommendation applies: ${actionV1}`),
    0,
    'contradicted assessment removes the recommendation from the model-visible prompt',
  );

  // Unknown: flags missing information while keeping the frozen skill body readable.
  service.updateVisibleState({ diversity: undefined });
  const unknown = service.assessBoundSkill();
  assert.equal(unknown.overall, 'unknown', 'a missing visible value yields unknown, not contradicted');
  assert.equal(unknown.recommendedAction, null);
  assert.equal(unknown.needsMoreInformation, true, 'unknown conditions request more information');
  const unknownPrompt = await assembleMemory(ctx);
  assert.equal(occurrences(unknownPrompt.contextText, 'Condition assessment: unknown'), 1);
  assert.ok(
    unknownPrompt.contextText.includes('critical condition unknown'),
    'unknown assessment tells the executor that information is missing',
  );

  // Rebinding selects that version's immutable content and conditions.
  service.bindSkillVersion(v1);
  service.updateVisibleState({ diversity: 0.1 });
  assert.equal(service.assessBoundSkill().overall, 'supported', 'v1 conditions remain those of v1 after rebinding');
  service.bindSkillVersion(v2);
  const v2Assessment = service.assessBoundSkill();
  assert.equal(v2Assessment.overall, 'contradicted', 'v2 evaluates its own declared conditions, not v1 content');
  const v2Prompt = await assembleMemory(ctx);
  assert.ok(v2Prompt.contextText.includes(bodyV2), 'rebound v2 body is rendered');
  assert.equal(occurrences(v2Prompt.contextText, v1), 0, 'old bound version becomes the historical listing, not the bound block');

  // Negative inputs must be rejected without corrupting the bound version.
  assert.throws(() => service.recordExperience({ objective: '' }), /objective/);
  assert.throws(
    () => service.recordExperience({ objective: 'bad trace', trace: [{ kind: 'guess', action: 'a' }] }),
    /kind/,
  );
  assert.throws(
    () => service.publishSkill({ name: 'bad', description: 'd', body: 'b', conditions: [{ key: 'k', op: 'bogus' }] }),
    /op/,
  );
  assert.throws(() => service.updateVisibleState(null), /visible state/);
  assert.throws(() => service.bindSkillVersion('missing@999'), /unknown skill version/);
  assert.equal(service.boundSkillVersion(), v2, 'a rejected bind leaves the previous frozen version intact');

  const finalSnapshot = service.snapshot();
  assert.equal(finalSnapshot.boundSkillVersionId, v2);
  assert.ok(
    finalSnapshot.experiences.some((experience) => experience.id === expId && experience.objective === expObjective),
    'snapshot preserves the recorded ledger entry',
  );
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'contextMemory');
  assert.ok(entryId, 'the integration check must be bound to an entry id');
  assert.equal(typeof runTask, 'function', 'runTask must be provided by the real host');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, `the real service ${SERVICE_NAME} must be registered in the fresh profile`);
  assert.equal(typeof service.recordExperience, 'function');

  const marker = makeMarker('INTEG-OBJ');
  const action = makeMarker('INTEG-ACTION');
  const versionBody = makeMarker('INTEG-BODY');
  const firstPrompt = '报告当前可用的科学记忆状态。';
  const firstReply = '当前没有绑定的技能版本。';

  // Phase 1: real agent turn before the task input exists; no fabricated context.
  const baseline = await runTask({ prompt: firstPrompt, responses: [firstReply] });
  assert.ok(Array.isArray(baseline.requests) && baseline.requests.length >= 1, 'a real model request is recorded');
  assert.ok(Array.isArray(baseline.events) && baseline.events.length >= 1, 'the real session records events');
  const baselineText = visibleText(baseline.requests[baseline.requests.length - 1]);
  assert.ok(baselineText.includes(firstPrompt), 'baseline request contains the real user prompt');
  assert.equal(occurrences(baselineText, marker), 0, 'baseline request cannot contain memory that was never recorded');
  assert.deepEqual(
    ctx.reflect.get(SERVICE_NAME).snapshot().experiences.filter((experience) => experience.objective === marker),
    [],
    'baseline service state independently confirms the marker is absent',
  );

  // Phase 2: set the task input through the real service before the agent turn.
  let versionId = null;
  const secondPrompt = '依据已绑定的科学技能版本处理本轮任务。';
  const secondReply = '已依据绑定的技能版本与条件评估执行。';
  const second = await runTask({
    prompt: secondPrompt,
    responses: [secondReply],
    before: (agent) => {
      assert.ok(agent, 'before receives the real agent handle');
      const live = ctx.reflect.get(SERVICE_NAME);
      assert.ok(live && typeof live.recordExperience === 'function');
      live.recordExperience({
        objective: marker,
        constraints: ['keep scaffold'],
        publicInputs: { smiles: 'CCO' },
        trace: [
          { kind: 'observation', action: 'run rdkit', content: { qed: 0.42 } },
          { kind: 'interpretation', action: 'judge', content: 'needs broader exploration' },
          { kind: 'evaluation', action: 'score', content: { gain: 0.1 } },
        ],
        deliverable: { smiles: 'CCCO' },
        feedback: { success: true },
      });
      versionId = live.publishSkill({
        name: 'integration-diversity-first',
        description: 'expand sources when properties are met but diversity is low',
        body: versionBody,
        conditions: [{ key: 'diversity', op: 'lt', value: 0.3 }],
        recommendedAction: action,
        limits: ['only when required properties are already met'],
        resources: ['ref:integration'],
      });
      live.bindSkillVersion(versionId);
      live.updateVisibleState({ diversity: 0.1 });
      const assessment = live.assessBoundSkill();
      assert.equal(assessment.overall, 'supported', 'the bound condition holds in the real visible state');
      assert.equal(assessment.recommendedAction, action);
      assert.equal(live.snapshot().boundSkillVersionId, versionId, 'the task is bound to exactly one version');
    },
    after: (agent, { requests, events }) => {
      assert.ok(agent, 'after receives the real agent handle');
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'the real model turned at least once');
      const requestText = visibleText(requests[requests.length - 1]);
      assert.ok(requestText.includes(secondPrompt), 'the second real request contains its user prompt');
      assert.equal(occurrences(requestText, marker), 1, 'the recorded objective enters the model-visible context exactly once');
      assert.equal(
        occurrences(requestText, `Bound skill version (frozen for this task): ${versionId}`),
        1,
        'the frozen bound skill version enters the model-visible context exactly once',
      );
      assert.equal(occurrences(requestText, versionBody), 1, 'the bound skill body enters the request once');
      assert.equal(
        occurrences(requestText, `recommendation applies: ${action}`),
        1,
        'the supported assessment recommendation enters the request once',
      );
      assert.equal(occurrences(requestText, 'Condition assessment: supported'), 1);

      assert.ok(Array.isArray(events) && events.length >= 1, 'the session recorded events');
      assert.ok(
        JSON.stringify(events).includes(secondReply),
        'the deterministic assistant reply is present in the real session events',
      );

      const live = ctx.reflect.get(SERVICE_NAME);
      const snapshot = live.snapshot();
      assert.equal(snapshot.boundSkillVersionId, versionId, 'service state still holds the frozen binding after the turn');
      assert.equal(snapshot.assessment.overall, 'supported', 'service state still holds the fresh assessment');
      assert.ok(
        snapshot.experiences.some((experience) => experience.objective === marker),
        'service state still holds the recorded experience after the turn',
      );
      assert.equal(live.getSkillVersion(versionId).skill.body, versionBody);
    },
  });

  assert.ok(versionId, 'the before hook actually bound a version');
  assert.ok(Array.isArray(second.requests) && second.requests.length >= 1);
}