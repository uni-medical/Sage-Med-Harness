// LOCKED: false
/**
 * Independent host-behavior acceptance for the POPPER context-memory Entry.
 *
 * The check never imports Entry source and never builds a fake ctx. It reads the
 * live service registered by the loaded Entry, inspects real prompt assemblies,
 * and verifies that a real Agent turn receives the metadata rule and the
 * three classes of cross-round memory. Deterministic responses only; no model
 * request leaves the host.
 */

const PREFIX = 'popperDesignContextMemory';
const SERVICE = `${PREFIX}Memory`;
const TURN_PROMPT =
  'Use the recorded falsification rounds to choose the next test and avoid repeating failed or rejected proposals.';

function pick(entries, prefix) {
  return (Array.isArray(entries) ? entries : []).filter(
    (entry) => entry && typeof entry.name === 'string' && entry.name.startsWith(`${prefix}.`),
  );
}

/**
 * Read only the text blocks of messages[].content, preserving the original
 * line boundaries. Source metadata and cross-request history are not merged.
 */
function messageText(request) {
  const lines = [];
  const messages = Array.isArray(request && request.messages) ? request.messages : [];
  for (const message of messages) {
    const content = message && message.content;
    if (typeof content === 'string') {
      lines.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') {
        lines.push(block.text);
      }
    }
  }
  return lines.join('\n');
}

function occurrences(text, token) {
  return text.split(token).length - 1;
}

function historyOf(assert, assembled) {
  const histories = pick(assembled.contexts, PREFIX);
  assert.equal(
    histories.length,
    1,
    `exactly one ${PREFIX}.* dynamic context must be assembled, got ${histories.length}`,
  );
  assert.equal(typeof histories[0].text, 'string', 'assembled dynamic context text must be a string');
  return histories[0].text;
}

/** Runtime: real registry service, prompt section, dynamic context, budgets, counterexamples. */
export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'contextMemory', 'Entry must be checked in the contextMemory role');
  assert.ok(
    ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function',
    'a real ctx.systemPrompt.assemble is required',
  );
  assert.ok(
    ctx.reflect && typeof ctx.reflect.get === 'function',
    'a real ctx.reflect.get is required to read the registered service',
  );

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service, `the loaded Entry must register the live service ${SERVICE}`);
  for (const method of [
    'getState',
    'setState',
    'recordSuccess',
    'recordFailure',
    'recordRejected',
    'clear',
    'render',
  ]) {
    assert.equal(typeof service[method], 'function', `${SERVICE}.${method} must be callable`);
  }

  service.clear();

  // The metadata-isolation rule is a system-prompt section, not a context.
  const empty = await ctx.systemPrompt.assemble({});
  const sections = pick(empty.sections, PREFIX);
  assert.equal(
    sections.length,
    1,
    `exactly one ${PREFIX}.* system-prompt section must be assembled, got ${sections.length}`,
  );
  assert.equal(typeof sections[0].text, 'string', 'metadata rule section text must be a string');
  const rule = sections[0].text;
  const ruleLower = rule.toLowerCase();
  assert.ok(ruleLower.includes('metadata'), 'metadata rule must name the metadata-only boundary');
  assert.ok(ruleLower.includes('column'), 'metadata rule must allow schema/column information');
  assert.ok(ruleLower.includes('example row'), 'metadata rule must allow example rows');
  assert.ok(ruleLower.includes('raw data'), 'metadata rule must forbid raw data');
  assert.ok(
    ruleLower.includes('must not see raw data'),
    'metadata rule must state the raw-data prohibition, not just mention the words',
  );
  assert.ok(ruleLower.includes('summary statistic'), 'metadata rule must forbid summary statistics');

  // The cross-round memory is a dynamic context; with an empty store it must say so.
  const initial = historyOf(assert, empty);
  assert.ok(
    initial.includes('No prior falsification rounds'),
    'empty memory must tell the design agent that no prior rounds exist',
  );

  // Three declared memory classes, with the values the next round needs.
  const successToken = 'AcceptanceTissueCorrelation';
  const failureToken = 'AcceptanceOverlapFailure';
  const rejectedToken = 'AcceptanceContrastRejected';
  assert.equal(
    service.recordSuccess({
      name: successToken,
      pValue: 0.031,
      nullHypothesis: 'no tissue correlation',
    }),
    true,
    'a valid successful sub-hypothesis must be recorded',
  );
  assert.equal(
    service.recordFailure({ name: failureToken, reason: 'duplicate row index' }),
    true,
    'a valid failed experiment must be recorded',
  );
  assert.equal(
    service.recordRejected({ name: rejectedToken, relevanceScore: 0.6, reason: 'indirect evidence' }),
    true,
    'a valid rejected proposal must be recorded',
  );

  const filledAssembled = await ctx.systemPrompt.assemble({});
  const filled = historyOf(assert, filledAssembled);
  assert.notEqual(filled, initial, 'each assemble must re-render newly recorded memory');
  assert.ok(filled.includes(successToken), 'successful sub-hypothesis name must be injected');
  assert.ok(filled.includes('0.031'), 'successful sub-hypothesis p-value must be injected');
  assert.ok(filled.includes('no tissue correlation'), 'successful null hypothesis must be injected');
  assert.ok(filled.includes(failureToken), 'failed experiment name must be injected');
  assert.ok(filled.includes('duplicate row index'), 'failure reason must be injected');
  assert.ok(filled.includes(rejectedToken), 'rejected proposal name must be injected');
  assert.ok(filled.includes('0.6'), 'rejected proposal relevance score must be injected');
  assert.ok(filled.includes('indirect evidence'), 'rejection reason must be injected');
  assert.match(
    filled,
    /(do not repeat|do not resubmit|avoid redundant)/i,
    'memory must instruct the design agent to avoid redundant proposals',
  );

  const state = service.getState();
  assert.equal(state.successes.length, 1, 'state must hold the one valid success');
  assert.equal(state.failures.length, 1, 'state must hold the one valid failure');
  assert.equal(state.rejected.length, 1, 'state must hold the one valid rejection');

  // Counterexample: unusable records must be rejected without polluting the prompt.
  assert.equal(service.recordSuccess({}), false, 'a success without a name must be rejected');
  assert.equal(service.recordFailure({ name: '   ' }), false, 'a failure with a blank name must be rejected');
  assert.equal(service.recordRejected({}), false, 'a rejection without a name must be rejected');
  const afterInvalid = historyOf(assert, await ctx.systemPrompt.assemble({}));
  assert.equal(
    afterInvalid,
    filled,
    'rejected records must not add empty or bogus entries to the assembled memory',
  );

  // Entry-count budget: a bounded tail window, not unbounded growth.
  service.clear();
  const countToken = (index) => `CountProbe${String(index).padStart(2, '0')}`;
  for (let index = 0; index < 60; index += 1) {
    assert.equal(
      service.recordSuccess({ name: countToken(index), pValue: 0.5 }),
      true,
      `short success ${index} must be recordable`,
    );
  }
  const countText = historyOf(assert, await ctx.systemPrompt.assemble({}));
  const visible = [];
  for (let index = 0; index < 60; index += 1) {
    if (countText.includes(countToken(index))) visible.push(index);
  }
  assert.ok(visible.length > 0, 'the entry-count-bounded memory must retain recent entries');
  assert.ok(
    visible.length < 60,
    `entry-count truncation must drop old short entries, but all ${visible.length} were visible`,
  );

  service.recordSuccess({ name: 'CountProbe60', pValue: 0.5 });
  const nextCountText = historyOf(assert, await ctx.systemPrompt.assemble({}));
  const nextVisible = [];
  for (let index = 0; index <= 60; index += 1) {
    if (nextCountText.includes(countToken(index))) nextVisible.push(index);
  }
  assert.ok(nextCountText.includes('CountProbe60'), 'the newest entry must enter the bounded window');
  assert.equal(
    nextVisible.length,
    visible.length,
    'the entry-count window must stay the same size when one more record arrives',
  );
  assert.ok(
    !nextCountText.includes(countToken(visible[0])),
    'the oldest entry must leave the bounded window when a newer record arrives',
  );

  // Character budget: max-length records exceed the budget, so the tail is cut mid-entry.
  service.clear();
  const longName = (index) => `CharProbe${String(index).padStart(2, '0')}${'X'.repeat(148)}`;
  for (let index = 0; index < 12; index += 1) {
    assert.equal(
      service.recordSuccess({
        name: longName(index),
        pValue: 0.5,
        nullHypothesis: 'H'.repeat(235),
      }),
      true,
      `long success ${index} must be recordable`,
    );
  }
  const charText = historyOf(assert, await ctx.systemPrompt.assemble({}));
  assert.ok(
    charText.length <= 4000,
    `the declared 4000-character memory budget must bound the assembled text, got ${charText.length}`,
  );
  assert.ok(
    charText.includes('CharProbe00'),
    'character truncation must cut the tail rather than drop the oldest entries first',
  );
  assert.ok(
    !charText.includes('CharProbe11'),
    'records beyond the character budget must not reach the prompt',
  );
  assert.ok(
    !charText.endsWith(']'),
    'the assembled memory must be cut mid-entry by the character budget, not merely by the entry count',
  );

  service.clear();
  return { ok: true, service: SERVICE };
}

/** Integration: the mechanism must change the real Agent's model-visible input across turns. */
export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'contextMemory', 'Entry must be checked in the contextMemory role');
  assert.equal(typeof runTask, 'function', 'a real runTask driver is required');
  assert.ok(
    ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function',
    'a real ctx.systemPrompt.assemble is required',
  );
  assert.ok(
    ctx.reflect && typeof ctx.reflect.get === 'function',
    'a real ctx.reflect.get is required to read the registered service',
  );

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service, `the loaded Entry must register the live service ${SERVICE}`);
  for (const method of ['recordSuccess', 'recordFailure', 'recordRejected', 'clear', 'render', 'getState']) {
    assert.equal(typeof service[method], 'function', `${SERVICE}.${method} must be callable`);
  }

  const successToken = 'IntSuccessCorrelation';
  const failureToken = 'IntFailureDuplicateIndex';
  const rejectedToken = 'IntRejectedIndirect';
  let phase1Before = false;

  // Phase 1: set the task input through the live service inside before(agent).
  const first = await runTask({
    prompt: TURN_PROMPT,
    responses: ['I will avoid the recorded failure and propose a different falsification test.'],
    before(agent) {
      assert.ok(agent && typeof agent === 'object', 'before(agent) must receive the real Agent handle');
      phase1Before = true;
      service.clear();
      assert.equal(
        service.recordSuccess({
          name: successToken,
          pValue: 0.031,
          nullHypothesis: 'no correlation',
        }),
        true,
        'phase 1 must record the successful sub-hypothesis',
      );
      assert.equal(
        service.recordFailure({ name: failureToken, reason: 'duplicate row index' }),
        true,
        'phase 1 must record the failed experiment',
      );
      assert.equal(
        service.recordRejected({ name: rejectedToken, relevanceScore: 0.6, reason: 'indirect evidence' }),
        true,
        'phase 1 must record the rejected proposal',
      );
      const rendered = service.render();
      assert.ok(
        rendered.includes(successToken) &&
          rendered.includes(failureToken) &&
          rendered.includes(rejectedToken),
        'the before hook must drive the live memory state used by the turn',
      );
    },
  });
  assert.ok(phase1Before, 'runTask must invoke before(agent) for phase 1');
  assert.ok(
    Array.isArray(first.requests) && first.requests.length >= 1,
    'phase 1 must produce at least one real model request',
  );
  const firstText = messageText(first.requests[0]);
  assert.ok(firstText.includes(successToken), 'phase 1 prompt must carry the successful sub-hypothesis');
  assert.ok(firstText.includes('0.031'), 'phase 1 prompt must carry the success p-value');
  assert.ok(firstText.includes(failureToken), 'phase 1 prompt must carry the failed experiment');
  assert.ok(firstText.includes('duplicate row index'), 'phase 1 prompt must carry the failure reason');
  assert.ok(firstText.includes(rejectedToken), 'phase 1 prompt must carry the rejected proposal');
  assert.ok(firstText.includes('Prior falsification rounds'), 'phase 1 prompt must carry the memory block');
  assert.ok(
    firstText.toLowerCase().includes('must not see raw data'),
    'phase 1 system prompt must carry the metadata-isolation rule',
  );
  assert.ok(
    firstText.toLowerCase().includes('summary statistic'),
    'phase 1 system prompt must forbid summary statistics',
  );
  assert.equal(
    occurrences(firstText, failureToken),
    1,
    'the memory token must appear exactly once in the first request body',
  );

  // Phase 2: new memory recorded before the next turn must actually change the next prompt.
  const secondToken = 'IntSecondRoundFailure';
  let phase2Before = false;
  const second = await runTask({
    prompt: 'Reconsider the next falsification test with the newly recorded failed experiment.',
    responses: ['The new failed experiment is excluded; I propose a fresh test.'],
    before(agent) {
      assert.ok(agent && typeof agent === 'object', 'before(agent) must receive the real Agent handle');
      phase2Before = true;
      assert.equal(
        service.recordFailure({ name: secondToken, reason: 'missing schema column' }),
        true,
        'phase 2 must record the new failed experiment',
      );
      const state = service.getState();
      assert.equal(state.failures.length, 2, 'phase 2 memory state must retain both failures');
      const rendered = service.render();
      assert.ok(rendered.includes(secondToken), 'phase 2 memory must include the new failure');
      assert.ok(rendered.includes(failureToken), 'phase 2 memory must retain the first-round failure');
    },
  });
  assert.ok(phase2Before, 'runTask must invoke before(agent) for phase 2');
  assert.ok(
    Array.isArray(second.requests) && second.requests.length >= 1,
    'phase 2 must produce at least one real model request',
  );
  const secondText = messageText(second.requests[0]);
  assert.ok(secondText.includes(secondToken), 'the second turn must see the newly recorded failure');
  assert.ok(secondText.includes(failureToken), 'the second turn must retain the earlier failure');
  assert.equal(
    !firstText.includes(secondToken),
    true,
    'the second-round token must not have been visible before it was recorded',
  );
  assert.equal(
    occurrences(secondText, secondToken),
    1,
    'the new failure must appear exactly once in the second request body',
  );

  // Phase 3: the entry-count budget must affect what the real Agent receives.
  const oldestToken = 'IntCountProbe00';
  const newestToken = 'IntCountProbe59';
  let phase3Before = false;
  const truncated = await runTask({
    prompt: 'Use only the retained recent falsification history.',
    responses: ['I will use the retained history and avoid older duplicate tests.'],
    before(agent) {
      assert.ok(agent && typeof agent === 'object', 'before(agent) must receive the real Agent handle');
      phase3Before = true;
      service.clear();
      for (let index = 0; index < 60; index += 1) {
        assert.equal(
          service.recordSuccess({
            name: `IntCountProbe${String(index).padStart(2, '0')}`,
            pValue: 0.5,
          }),
          true,
          `phase 3 must record probe ${index}`,
        );
      }
      const rendered = service.render();
      assert.ok(rendered.includes(newestToken), 'the newest probe must survive entry-count truncation');
      assert.ok(!rendered.includes(oldestToken), 'the oldest probe must be dropped before the turn');
    },
  });
  assert.ok(phase3Before, 'runTask must invoke before(agent) for phase 3');
  assert.ok(
    Array.isArray(truncated.requests) && truncated.requests.length >= 1,
    'phase 3 must produce at least one real model request',
  );
  const truncatedText = messageText(truncated.requests[0]);
  assert.ok(truncatedText.includes(newestToken), 'the real prompt must contain the newest retained probe');
  assert.equal(
    truncatedText.includes(oldestToken),
    false,
    'the real prompt must not contain the entry-count-truncated probe',
  );

  service.clear();
  return { ok: true, phases: 3 };
}