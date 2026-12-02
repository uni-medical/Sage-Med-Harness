// LOCKED: false
/**
 * Independent acceptance for the WSI-Agents task-allocation routing extension.
 *
 * Paper basis: WSI-Agents (arXiv:2507.14680) task allocation module. The task
 * agent classifies the incoming WSI question, assigns it to a specialised
 * expert, and the expert selects M relevant models from the model zoo.
 *
 * This Entry declares only the reusable routing/planning subset: a `wsiTaskRouter`
 * ctx service (model registry, expert routing, deterministic classification,
 * capped/ordered model selection) plus a prompt-context injection that exposes
 * the current plan to the upper-layer orchestration. It does not replace the
 * AgentFactory, does not call any model/tool/network, and does not retry or
 * terminate a loop, so the honest acceptance boundary is: real service state
 * changes must change the routing material that a real DSH model request sees.
 */

const SERVICE_KEY = 'wsiTaskRouter';
const CONTEXT_NAME = 'wsiTaskRouter.plan';
const SECTION_NAME = 'wsiTaskRouter.guidance';

const DIAGNOSIS_QUESTION =
  'What is the histological classification and tumor type of this slide?';
const MORPHOLOGY_QUESTION =
  'Please describe the tissue structure and stroma of the slide.';
const TREATMENT_QUESTION =
  'What treatment and prognosis recommendation do you suggest?';
const UNMATCHED_QUESTION = 'zzz qqq';

function makeSuffix(entryId) {
  const cleaned = String(entryId ?? '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned.slice(-18) || 'entry';
}

function expectThrow(assert, ctor, label, fn) {
  try {
    fn();
  } catch (error) {
    assert.ok(
      error instanceof ctor,
      `${label}: expected ${ctor.name}, received ${
        error && error.constructor ? error.constructor.name : typeof error
      }`,
    );
    return;
  }
  assert.ok(false, `${label}: expected ${ctor.name} to be thrown`);
}

function resolveService(ctx, assert) {
  const service = ctx.reflect.get(SERVICE_KEY);
  assert.ok(
    service && typeof service === 'object',
    `real ctx service ${SERVICE_KEY} must be registered by the plugin`,
  );
  for (const method of ['registerModel', 'listModels', 'classify', 'plan', 'lastPlan']) {
    assert.equal(
      typeof service[method],
      'function',
      `${SERVICE_KEY}.${method} must be a function`,
    );
  }
  return service;
}

function messageText(message) {
  const content = message ? message.content : undefined;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') parts.push(block);
    else if (block && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

/** Model-visible text: only text blocks of messages[].content, no object walking. */
function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  return messages
    .map((message) => messageText(message))
    .filter((text) => text !== '')
    .join('\n');
}

function findMessageContaining(request, needle) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  let found = '';
  for (const message of messages) {
    const text = messageText(message);
    if (text.includes(needle)) found = text;
  }
  return found;
}

function normalizedLines(text) {
  return String(text)
    .split(/\r?\n/)
    .map((line) => line.trim());
}

function lineStartingWith(text, prefix) {
  const line = normalizedLines(text).find((entry) => entry.startsWith(prefix));
  return line === undefined ? null : line;
}

function candidateIdsFrom(snapshot) {
  const line = lineStartingWith(snapshot, 'Candidate models:');
  if (line === null) return null;
  const raw = line.slice('Candidate models:'.length).trim();
  if (raw === 'none' || raw === '') return [];
  return raw
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id !== '');
}

export async function runtimeCheck(ctx, assert, meta = {}) {
  const { entryId, role } = meta;
  assert.equal(role, 'orchestration');
  assert.ok(entryId, 'entryId is required');

  const service = resolveService(ctx, assert);
  const suffix = makeSuffix(entryId);
  const ids = {
    diagHigh: `rv-diag-high-${suffix}`,
    diagMid: `rv-diag-mid-${suffix}`,
    diagLow: `rv-diag-low-${suffix}`,
    diagZero: `rv-diag-zero-${suffix}`,
    reportA: `rv-rep-a-${suffix}`,
    reportB: `rv-rep-b-${suffix}`,
    treatment: `rv-treat-${suffix}`,
  };

  // Model registry: task labels, priorities, task de-duplication and id conflicts.
  const registeredHigh = service.registerModel({
    id: ids.diagHigh,
    tasks: ['diagnosis', 'diagnosis'],
    priority: 9,
  });
  assert.equal(registeredHigh.id, ids.diagHigh);
  assert.equal(registeredHigh.tasks.join(','), 'diagnosis');
  assert.equal(registeredHigh.priority, 9);

  service.registerModel({ id: ids.diagMid, tasks: ['diagnosis'], priority: 5 });
  service.registerModel({ id: ids.diagLow, tasks: ['diagnosis'], priority: 1 });
  service.registerModel({ id: ids.diagZero, tasks: ['diagnosis'], priority: 0 });
  service.registerModel({ id: ids.reportB, tasks: ['report'], priority: 4 });
  service.registerModel({ id: ids.reportA, tasks: ['report'], priority: 4 });
  service.registerModel({ id: ids.treatment, tasks: ['treatment'], priority: 6 });

  const listed = service.listModels();
  const listedHigh = listed.find((model) => model.id === ids.diagHigh);
  assert.ok(listedHigh, 'registered diagnosis model must be listed');
  assert.equal(listedHigh.tasks.join(','), 'diagnosis');
  assert.equal(listedHigh.priority, 9);
  assert.ok(
    listed.some((model) => model.id === ids.treatment),
    'registered treatment model must be listed',
  );

  // Keyword classification -> expert -> capped priority-ordered model list.
  const diagPlan = service.plan({ question: DIAGNOSIS_QUESTION, hasImage: true });
  assert.equal(diagPlan.taskType, 'diagnosis');
  assert.equal(diagPlan.classificationSource, 'keyword');
  assert.ok(
    diagPlan.matchedKeywords.includes('classification'),
    'diagnosis keyword match must be reported',
  );
  assert.equal(diagPlan.expert, 'diagnosis-expert');
  const diagPriorityOrder = [ids.diagHigh, ids.diagMid, ids.diagLow, ids.diagZero];
  assert.ok(
    diagPlan.models.length >= 1 && diagPlan.models.length < diagPriorityOrder.length,
    'model selection must apply an upper bound below the candidate count',
  );
  assert.equal(
    diagPlan.models.join(','),
    diagPriorityOrder.slice(0, diagPlan.models.length).join(','),
    'models must be ordered by priority and the lowest priority must be capped out',
  );
  assert.equal(
    diagPlan.models.includes(ids.diagZero),
    false,
    'lowest-priority candidate must be dropped by the cap',
  );
  assert.equal(diagPlan.parallel, true, 'a multi-model plan must be marked parallel');
  assert.equal(diagPlan.hasImage, true);

  // A different task type routes to a different expert; no morphology model exists.
  const morphPlan = service.plan({ question: MORPHOLOGY_QUESTION });
  assert.equal(morphPlan.taskType, 'morphology');
  assert.equal(morphPlan.classificationSource, 'keyword');
  assert.equal(morphPlan.expert, 'morphology-expert');
  assert.equal(morphPlan.models.length, 0);
  assert.equal(morphPlan.parallel, false);

  // Keyword classification of the treatment task.
  const treatmentPlan = service.plan({ question: TREATMENT_QUESTION });
  assert.equal(treatmentPlan.taskType, 'treatment');
  assert.equal(treatmentPlan.expert, 'treatment-expert');
  assert.equal(treatmentPlan.models.join(','), ids.treatment);

  // Explicit task type bypasses keyword scoring and ties break by id ascending.
  const explicitPlan = service.plan({
    question: UNMATCHED_QUESTION,
    taskType: 'report',
  });
  assert.equal(explicitPlan.taskType, 'report');
  assert.equal(explicitPlan.classificationSource, 'explicit');
  assert.equal(explicitPlan.matchedKeywords.length, 0);
  assert.equal(explicitPlan.expert, 'report-expert');
  assert.equal(
    explicitPlan.models.join(','),
    [ids.reportA, ids.reportB].join(','),
    'equal priorities must be ordered by model id ascending',
  );

  const classified = service.classify(UNMATCHED_QUESTION, 'diagnosis');
  assert.equal(classified.taskType, 'diagnosis');
  assert.equal(classified.source, 'explicit');

  // Negative and boundary paths.
  const emptyPlan = service.plan({ question: '   ' });
  assert.equal(emptyPlan.taskType, 'unknown');
  assert.equal(emptyPlan.classificationSource, 'empty');
  assert.equal(emptyPlan.expert, 'general-expert');

  const unknownPlan = service.plan({ question: UNMATCHED_QUESTION });
  assert.equal(unknownPlan.taskType, 'unknown');
  assert.equal(unknownPlan.classificationSource, 'no-match');
  assert.equal(unknownPlan.expert, 'general-expert');
  assert.equal(unknownPlan.models.length, 0);
  assert.equal(unknownPlan.parallel, false);

  const lastPlan = service.lastPlan();
  assert.ok(lastPlan, 'lastPlan must expose the most recent plan');
  assert.equal(lastPlan.taskType, 'unknown');
  assert.equal(lastPlan.classificationSource, 'no-match');

  expectThrow(assert, RangeError, 'duplicate model id', () =>
    service.registerModel({ id: ids.diagHigh, tasks: ['report'], priority: 1 }),
  );
  expectThrow(assert, RangeError, 'unsupported model task type', () =>
    service.registerModel({ id: `rv-bogus-task-${suffix}`, tasks: ['bogus'] }),
  );
  expectThrow(assert, RangeError, 'empty model task list', () =>
    service.registerModel({ id: `rv-empty-${suffix}`, tasks: [] }),
  );
  expectThrow(assert, RangeError, 'unsupported explicit task type', () =>
    service.plan({ question: 'x', taskType: 'bogus' }),
  );
  expectThrow(assert, TypeError, 'non-string question', () =>
    service.plan({ question: 123 }),
  );

  // The same plan state must be exposed through the real prompt assembly.
  const assembled = await ctx.systemPrompt.assemble({});
  const contexts = Array.isArray(assembled.contexts) ? assembled.contexts : [];
  const routerContext = contexts.find((entry) => entry.name === CONTEXT_NAME);
  assert.ok(
    routerContext,
    `assembled prompt must contain the ${CONTEXT_NAME} runtime context`,
  );
  assert.match(routerContext.text, /Task type: unknown \(source: no-match\)/);
  assert.match(routerContext.text, /Assigned expert: general-expert/);
  assert.match(routerContext.text, /Candidate models: none/);
  assert.match(routerContext.text, /Parallel dispatch: no/);

  const sections = Array.isArray(assembled.sections) ? assembled.sections : [];
  const guidance = sections.find((entry) => entry.name === SECTION_NAME);
  assert.ok(guidance, `assembled prompt must contain the ${SECTION_NAME} section`);
  assert.match(guidance.text, /task router/i);
}

/**
 * Real-host behaviour: each phase changes router state through the installed
 * ctx service, then a real Agent turn must carry the corresponding routing
 * plan into the model-visible request body.
 */
export async function integrationCheck(ctx, assert, meta = {}) {
  const { entryId, role, runTask } = meta;
  assert.equal(role, 'orchestration');
  assert.ok(entryId, 'entryId is required');
  assert.equal(typeof runTask, 'function', 'runTask is required');

  const suffix = makeSuffix(entryId);
  const ids = {
    diagHigh: `it-diag-high-${suffix}`,
    diagMid: `it-diag-mid-${suffix}`,
    diagLow: `it-diag-low-${suffix}`,
    diagZero: `it-diag-zero-${suffix}`,
    treatment: `it-treat-${suffix}`,
    report: `it-rep-${suffix}`,
  };

  const service = resolveService(ctx, assert);
  let modelsReady = false;
  const ensureModels = () => {
    if (modelsReady) return;
    service.registerModel({ id: ids.diagHigh, tasks: ['diagnosis'], priority: 9 });
    service.registerModel({ id: ids.diagMid, tasks: ['diagnosis'], priority: 5 });
    service.registerModel({ id: ids.diagLow, tasks: ['diagnosis'], priority: 1 });
    service.registerModel({ id: ids.diagZero, tasks: ['diagnosis'], priority: 0 });
    service.registerModel({ id: ids.treatment, tasks: ['treatment'], priority: 6 });
    service.registerModel({ id: ids.report, tasks: ['report'], priority: 3 });
    modelsReady = true;
  };

  // Phase 1: keyword classification -> diagnosis expert -> registered models.
  const phaseOne = await runTask({
    prompt: 'Please route the attached whole-slide-image case.',
    responses: ['Routing plan acknowledged for the diagnostic case.'],
    before() {
      const live = resolveService(ctx, assert);
      ensureModels();
      const plan = live.plan({ question: DIAGNOSIS_QUESTION, hasImage: true });
      assert.equal(plan.taskType, 'diagnosis');
      assert.equal(plan.expert, 'diagnosis-expert');
      assert.ok(plan.models.length > 1, 'diagnosis phase must have several models');
    },
    after(agent, result) {
      assert.ok(agent, 'real Agent handle must be provided to after()');
      assert.ok(Array.isArray(result.requests) && result.requests.length >= 1);
      const request = result.requests[0];
      const snapshot = findMessageContaining(
        request,
        'Task type: diagnosis (source: keyword)',
      );
      assert.ok(
        snapshot !== '',
        'the real model request must carry the diagnosis routing plan as context',
      );
      assert.ok(snapshot.includes('Assigned expert: diagnosis-expert'));
      const candidateIds = candidateIdsFrom(snapshot);
      assert.ok(candidateIds !== null, 'Candidate models line must be injected');
      const expectedOrder = [ids.diagHigh, ids.diagMid, ids.diagLow, ids.diagZero];
      assert.ok(
        candidateIds.length > 1 && candidateIds.length < expectedOrder.length,
        'injected model list must be capped below the candidate count',
      );
      assert.equal(
        candidateIds.join(','),
        expectedOrder.slice(0, candidateIds.length).join(','),
        'injected model list must follow priority order without the capped-out model',
      );
      assert.equal(candidateIds.includes(ids.diagZero), false);
      assert.ok(snapshot.includes('Parallel dispatch: yes'));
    },
  });
  assert.ok(Array.isArray(phaseOne.events), 'runTask must return session events');

  // Phase 2: explicit task type overrides the unmatched question text.
  const phaseTwo = await runTask({
    prompt: 'Proceed with the next case.',
    responses: ['Routing plan acknowledged for the explicit treatment route.'],
    before() {
      const live = resolveService(ctx, assert);
      ensureModels();
      const plan = live.plan({
        question: UNMATCHED_QUESTION,
        taskType: 'treatment',
      });
      assert.equal(plan.classificationSource, 'explicit');
      assert.equal(plan.expert, 'treatment-expert');
    },
    after(agent, result) {
      assert.ok(agent);
      assert.ok(Array.isArray(result.requests) && result.requests.length >= 1);
      const snapshot = findMessageContaining(
        result.requests[0],
        'Task type: treatment (source: explicit)',
      );
      assert.ok(
        snapshot !== '',
        'explicit task bypass must reach the real model request context',
      );
      assert.ok(snapshot.includes('Assigned expert: treatment-expert'));
      assert.ok(snapshot.includes(`Candidate models: ${ids.treatment}`));
      assert.ok(snapshot.includes('Parallel dispatch: no'));
    },
  });
  assert.ok(Array.isArray(phaseTwo.requests));

  // Phase 3: no keyword -> unknown fallback, empty plan, stale plan replaced.
  const phaseThree = await runTask({
    prompt: 'Unrelated question for fallback routing.',
    responses: ['No routing rule matched this question.'],
    before() {
      const live = resolveService(ctx, assert);
      ensureModels();
      const plan = live.plan({ question: UNMATCHED_QUESTION });
      assert.equal(plan.taskType, 'unknown');
      assert.equal(plan.expert, 'general-expert');
      assert.equal(plan.models.length, 0);
    },
    after(agent, result) {
      assert.ok(agent);
      assert.ok(Array.isArray(result.requests) && result.requests.length >= 1);
      const snapshot = findMessageContaining(
        result.requests[0],
        'Task type: unknown (source: no-match)',
      );
      assert.ok(
        snapshot !== '',
        'unknown fallback must replace the previous plan in the real request',
      );
      assert.ok(snapshot.includes('Assigned expert: general-expert'));
      assert.ok(snapshot.includes('Candidate models: none'));
      assert.ok(snapshot.includes('Parallel dispatch: no'));
    },
  });
  assert.ok(Array.isArray(phaseThree.requests));
  assert.ok(Array.isArray(phaseThree.events));
}