// LOCKED: false
/**
 * Independent acceptance check for the contextMemory entry
 * "meeting-summary long-term memory" (Virtual Lab meeting summaries).
 *
 * Declared mechanism (see entry capability):
 *  - a plugin-prefixed systemPrompt CONTEXT section that re-injects stored
 *    previous-meeting summaries into every prompt assembly;
 *  - summaries use the fixed Virtual Lab template: agenda, team-member input,
 *    recommendation, answers, next steps;
 *  - normalization/validation rejects malformed records without mutating state;
 *  - a merge input renders several parallel-meeting summaries.
 * Pure helper functions (normalize/render) remain covered by the installed
 * self-test; here every state change is driven through the real registered
 * service and observed through the real systemPrompt assembly / Agent request.
 *
 * Control flow (paper): the Principal Investigator's summary of a meeting is
 * persisted and quoted back verbatim at the start of the next meeting; parallel
 * meeting summaries are merged into one answer. The plugin implements this as a
 * context extension, not as a replacement of the native contextMemory plugin or
 * the ReAct loop, so the check verifies context re-injection, not orchestration.
 */

const SERVICE_NAME = 'medContextMeetingSummary';
const SECTION_HINT = 'med-context-meeting-summary';
const HEADER = 'Here are summaries of the previous meetings:';
const TEMPLATE_LABELS = [
  '#### Agenda',
  '#### Team Member Input',
  '#### Recommendation',
  '#### Answers',
  '#### Next Steps',
];

const SUMMARY_A = {
  title: 'Validation meeting alpha-K7',
  agenda: 'Decide whether to modify existing nanobodies or design them de novo.',
  teamMemberInput: 'Immunologist favours modifying Ty1; ML specialist proposes ESM scoring.',
  recommendation: 'Modify existing nanobodies and score mutations with ESM, AlphaFold-Multimer and Rosetta.',
  answers: '1. Nanobodies. 2. Modify existing. 3. Ty1, H11-D4, Nb6.',
  nextSteps: 'Select tools, then implement ESM, AlphaFold-Multimer and Rosetta.',
};

const SUMMARY_B = {
  title: 'Validation meeting beta-Q2',
  agenda: 'Select machine learning and computational tools for mutation scoring.',
  teamMemberInput: 'Computational biologist proposes AlphaFold-Multimer; ML specialist proposes ESM.',
  recommendation: 'Use pre-trained ESM plus AlphaFold-Multimer before Rosetta.',
  answers: '1. ESM, AlphaFold2, Rosetta, GROMACS. 2. Score mutations in that order.',
  nextSteps: 'Run ESM screening, then fold top candidates, then score binding energy.',
};

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Read only the text blocks of one message content value. */
function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block);
      continue;
    }
    if (isPlainObject(block) && typeof block.text === 'string') {
      if (block.type === undefined || block.type === 'text') parts.push(block.text);
    }
  }
  return parts.join('\n');
}

/** Concatenated text blocks of a single real model request. */
function textOfRequest(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  return messages
    .map((message) => textOfContent(message?.content))
    .filter((text) => text.length > 0)
    .join('\n\n');
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

function requireService(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'a real DSH context is required');
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object', `registered service ${SERVICE_NAME} must be provided`);
  for (const method of ['add', 'list', 'clear', 'render', 'renderMerge']) {
    assert.equal(typeof service[method], 'function', `${SERVICE_NAME}.${method} must be a real function`);
  }
  return service;
}

function findMeetingContext(assembly, assert) {
  const contexts = Array.isArray(assembly?.contexts) ? assembly.contexts : [];
  const matches = contexts.filter(
    (context) => typeof context?.name === 'string' && context.name.includes(SECTION_HINT),
  );
  assert.equal(
    matches.length,
    1,
    `assembly must expose exactly one plugin-prefixed meeting-summary context (names: ${contexts
      .map((context) => context?.name)
      .join(', ')})`,
  );
  const section = matches[0];
  assert.ok(
    section.name.startsWith(SECTION_HINT),
    `context name must carry the plugin prefix, got ${section.name}`,
  );
  assert.ok(
    typeof section.text === 'string',
    'the meeting-summary context contribution must resolve to text',
  );
  return section;
}

function assertTemplateOrder(assert, text, label) {
  let previous = -1;
  for (const heading of TEMPLATE_LABELS) {
    const index = text.indexOf(heading);
    assert.ok(index >= 0, `${label}: rendered summary must include ${heading}`);
    assert.ok(index > previous, `${label}: ${heading} must follow the fixed template order`);
    previous = index;
  }
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'contextMemory', 'this check binds to the contextMemory role');
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real installed DSH context');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'real systemPrompt service is required');
  const service = requireService(ctx, assert);

  // Deterministic starting point: empty store -> empty context contribution.
  service.clear();
  const empty = await ctx.systemPrompt.assemble({});
  const emptySection = findMeetingContext(empty, assert);
  assert.equal(emptySection.text, '', 'with no stored meeting summary the context must contribute nothing');
  assert.equal(service.list().length, 0, 'service state must be empty after clear');

  // Add one summary through the real service and observe the assembly change.
  service.add(SUMMARY_A);
  const one = await ctx.systemPrompt.assemble({});
  const oneSection = findMeetingContext(one, assert);
  assert.notEqual(oneSection.text, '', 'adding a summary must change the assembled context');
  assert.ok(oneSection.text.includes(HEADER), 'assembled context must keep the Virtual Lab previous-meetings header');
  assert.ok(oneSection.text.includes(SUMMARY_A.title), 'assembled context must quote the stored summary title');
  assert.ok(oneSection.text.includes(SUMMARY_A.recommendation), 'assembled context must quote the recommendation');
  assert.ok(oneSection.text.includes(SUMMARY_A.nextSteps), 'assembled context must quote the next steps');
  assertTemplateOrder(assert, oneSection.text, 'runtimeCheck');

  // A second summary accumulates without duplicating the first.
  service.add(SUMMARY_B);
  const two = await ctx.systemPrompt.assemble({});
  const twoSection = findMeetingContext(two, assert);
  assert.ok(twoSection.text.includes(SUMMARY_A.title), 'first summary must survive the second add');
  assert.ok(twoSection.text.includes(SUMMARY_B.title), 'second summary must be injected');
  assert.ok(
    twoSection.text.indexOf(SUMMARY_A.title) < twoSection.text.indexOf(SUMMARY_B.title),
    'summaries must keep their stored order (oldest first)',
  );
  assert.equal(countOccurrences(twoSection.text, SUMMARY_A.title), 1, 'a summary must be rendered once per assembly');
  assert.equal(countOccurrences(twoSection.text, HEADER), 1, 'the previous-meetings header must appear once');
  assert.equal(service.list().length, 2, 'service state must hold both summaries');

  // Counterexamples: malformed records are rejected and do not mutate state.
  const frozenText = twoSection.text;
  assert.throws(
    () => service.add({ agenda: 'missing the remaining template sections' }),
    (error) => error instanceof TypeError || error instanceof RangeError,
    'an incomplete summary must be rejected',
  );
  assert.throws(
    () => service.add({ ...SUMMARY_A, agenda: '   ' }),
    (error) => error instanceof TypeError || error instanceof RangeError,
    'a blank required section must be rejected',
  );
  assert.throws(
    () => service.add(null),
    (error) => error instanceof TypeError || error instanceof RangeError,
    'a non-object summary must be rejected',
  );
  assert.equal(service.list().length, 2, 'rejected input must not change the stored summaries');
  const afterInvalid = await ctx.systemPrompt.assemble({});
  assert.equal(
    findMeetingContext(afterInvalid, assert).text,
    frozenText,
    'rejected input must not change the assembled context',
  );

  // Parallel-meeting merge input for the PI merge meeting.
  assert.throws(
    () => service.renderMerge([]),
    (error) => error instanceof TypeError || error instanceof RangeError,
    'merge input must reject an empty meeting set',
  );
  const merge = service.renderMerge([SUMMARY_A, SUMMARY_B]);
  assert.ok(merge.includes(SUMMARY_A.title) && merge.includes(SUMMARY_B.title), 'merge input must quote every parallel summary');
  assert.ok(merge.includes('Parallel meeting 1'), 'merge input must label the first parallel meeting');
  assert.ok(merge.includes('Parallel meeting 2'), 'merge input must label the second parallel meeting');
  assert.ok(merge.includes(SUMMARY_B.recommendation), 'merge input must include mergeable recommendation text');

  // Clearing removes the contribution from the next assembly again.
  service.clear();
  const cleared = await ctx.systemPrompt.assemble({});
  assert.equal(findMeetingContext(cleared, assert).text, '', 'clear must remove the injected summaries from the context');
  assert.equal(service.list().length, 0, 'clear must empty the service state');
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck needs the real fresh-profile DSH context');
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper');
  assert.equal(role, 'contextMemory', 'this check binds to the contextMemory role');
  const service = requireService(ctx, assert);

  const controlPrompt = 'CONTROL-TURN-5d1: start the meeting series with no stored summaries and state what you rely on.';
  const controlAnswer = 'No prior meeting summaries are stored; I rely only on this agenda.';
  const controlMarker = 'Validation meeting control-5d1';

  // Control stage: the mechanism state is empty and the real request must not
  // carry the previous-meetings block.
  let controlBeforeCalled = false;
  const control = await runTask({
    prompt: controlPrompt,
    responses: [controlAnswer],
    before(agent) {
      assert.ok(agent && typeof agent === 'object', 'before must receive the real Agent');
      service.clear();
      controlBeforeCalled = true;
    },
  });
  assert.ok(controlBeforeCalled, 'control stage must call the real summary service before the turn');
  assert.ok(Array.isArray(control.requests) && control.requests.length >= 1, 'control turn must issue a real model request');
  const controlRequestText = textOfRequest(control.requests[0]);
  assert.equal(
    countOccurrences(controlRequestText, HEADER),
    0,
    'with an empty summary store the model request must not contain previous-meeting summaries',
  );
  assert.ok(
    countOccurrences(controlRequestText, controlMarker) === 0,
    'the control request must not invent an unsubmitted summary marker',
  );
  const controlAssembly = await ctx.systemPrompt.assemble({});
  assert.equal(
    findMeetingContext(controlAssembly, assert).text,
    '',
    'control stage must leave the real summary context empty',
  );

  // Positive stage: a summary submitted before the turn must reach the actual
  // model context, exactly once, using the fixed template.
  const prompt = 'MAIN-TURN-9c2: continue the meeting series and use the stored previous meeting as prior context.';
  const finalAnswer = 'Noted the previous meeting summary and continuing from its recommendation.';
  let beforeCalled = false;
  const result = await runTask({
    prompt,
    responses: [finalAnswer],
    before(agent) {
      assert.ok(agent && typeof agent === 'object', 'before must receive the real Agent');
      assert.equal(service.add(SUMMARY_A), 1, 'the real summary service must store the submitted summary');
      beforeCalled = true;
    },
    after(agent, evidence) {
      const {requests, events} = evidence ?? {};
      assert.ok(agent && typeof agent === 'object', 'after must receive the real Agent');
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'after must receive the real model requests');
      assert.ok(Array.isArray(events) && events.length >= 1, 'after must receive the real session events');
      const firstText = textOfRequest(requests[0]);
      assert.ok(firstText.includes(HEADER), 'the Agent model request must contain the previous-meetings block');
      assert.ok(firstText.includes(SUMMARY_A.title), 'the Agent model request must contain the stored summary title');
      assert.ok(firstText.includes(SUMMARY_A.recommendation), 'the Agent model request must contain the recommendation');
      assertTemplateOrder(assert, firstText, 'integrationCheck');
      assert.equal(
        countOccurrences(firstText, HEADER),
        1,
        'the previous-meetings header must be injected once into this request body',
      );
      assert.equal(
        countOccurrences(firstText, SUMMARY_A.title),
        1,
        'the stored summary title must appear once in this request body (no duplicate injection)',
      );
      assert.ok(firstText.includes(prompt), 'the model request must carry the submitted task prompt');
      const assistant = events.filter((event) => event.type === 'assistant/message').at(-1);
      assert.ok(assistant, 'the Agent turn must record a final assistant message');
      assert.ok(
        textOfContent(assistant.data?.message?.content).includes(finalAnswer),
        'the deterministic final answer must be recorded in the session events',
      );
    },
  });

  assert.ok(beforeCalled, 'positive stage must submit the summary through the real service before the turn');
  assert.ok(Array.isArray(result.requests) && result.requests.length >= 1, 'the Agent turn must issue real model requests');
  const requestsText = result.requests.map(textOfRequest);
  assert.ok(
    requestsText[0].includes(SUMMARY_A.title),
    'the first real request of the turn must be assembled after the summary was stored',
  );
  assert.ok(
    requestsText.every((text) => countOccurrences(text, SUMMARY_A.title) === 1),
    'each request must contain the stored summary exactly once (no duplicate injection)',
  );

  // Independent mechanism state after the turn.
  assert.equal(service.list().length, 1, 'the real service must still hold exactly the submitted summary');
  const assembled = await ctx.systemPrompt.assemble({});
  const section = findMeetingContext(assembled, assert);
  assert.ok(section.text.includes(SUMMARY_A.title), 'the live context must still contain the summary after the turn');
  const assistantEvents = result.events.filter((event) => event.type === 'assistant/message');
  assert.ok(assistantEvents.length >= 1, 'the positive turn must record assistant messages');
  assert.ok(
    textOfContent(assistantEvents.at(-1).data?.message?.content).includes(finalAnswer),
    'runTask must return the real assistant reply event for the deterministic response',
  );
}