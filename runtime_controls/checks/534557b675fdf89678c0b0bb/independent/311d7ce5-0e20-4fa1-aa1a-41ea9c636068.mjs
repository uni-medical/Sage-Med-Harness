// Independent acceptance check for the OpenScientist-style iterative analysis loop entry.
// It drives only real DSH surfaces: the registered loop service, the assembled system prompt,
// a real agent created by the integration task, and the deterministic model adapter.
import { randomUUID } from 'node:crypto';

const SERVICE = 'openscientistLoop';
const PROTOCOL_SECTION = 'openscientistLoop/protocol';
const PHASES = [
  'review-knowledge-state',
  'select-hypotheses',
  'execute-analysis',
  'search-literature',
  'integrate-findings',
];

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function requestText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : [];
  return messages.map((message) => contentText(message && message.content)).join('\n');
}

function requireService(ctx, assert) {
  const loop = ctx.reflect.get(SERVICE);
  assert.ok(loop && typeof loop === 'object', `real ctx must expose the ${SERVICE} service`);
  for (const method of [
    'start',
    'getState',
    'begin',
    'advance',
    'selectHypotheses',
    'recordAnalysis',
    'recordLiterature',
    'integrate',
    'complete',
    'stop',
    'feedback',
    'shouldContinue',
    'nextIteration',
    'report',
  ]) {
    assert.equal(typeof loop[method], 'function', `${SERVICE}.${method}() must be callable on the real service`);
  }
  return loop;
}

async function assembledProtocol(ctx, assert) {
  const assembled = await ctx.systemPrompt.assemble({});
  const sections = Array.isArray(assembled && assembled.sections) ? assembled.sections : [];
  const protocol = sections.find((section) => section && section.name === PROTOCOL_SECTION);
  assert.ok(protocol, `assembled system prompt must contain the ${PROTOCOL_SECTION} section`);
  assert.equal(typeof protocol.text, 'string');
  return protocol;
}

function assertPhaseOrder(text, assert, where) {
  const positions = PHASES.map((phase) => text.indexOf(phase));
  positions.forEach((position, index) => {
    assert.ok(position >= 0, `${where} must name phase "${PHASES[index]}"`);
  });
  for (let index = 1; index < positions.length; index += 1) {
    assert.ok(
      positions[index] > positions[index - 1],
      `${where} must present phases in order: "${PHASES[index - 1]}" before "${PHASES[index]}"`,
    );
  }
}

function runIteration(loop) {
  loop.begin();
  const iteration = loop.getState().iterations[loop.getState().iterations.length - 1].iteration;
  loop.selectHypotheses([`H-${iteration}`]);
  loop.advance(); // execute-analysis
  loop.recordAnalysis({ id: `A-${iteration}`, label: `analysis-${iteration}` });
  loop.advance(); // search-literature
  loop.recordLiterature({ query: `literature-${iteration}` });
  loop.advance(); // integrate-findings
  loop.integrate([{ id: `F-${iteration}`, statement: `finding-${iteration}` }]);
  loop.complete();
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.ok(entryId, 'entryId must be provided by the harness');
  assert.equal(role, 'orchestration', 'this entry declares the orchestration role');

  const loop = requireService(ctx, assert);

  // 1. Deterministic protocol must be part of the real assembled system prompt.
  const protocol = await assembledProtocol(ctx, assert);
  assertPhaseOrder(protocol.text, assert, 'protocol section');
  assert.match(
    protocol.text,
    /iteration budget:\s*10\b/i,
    'default configuration must advertise the paper default of 10 iterations',
  );

  // 2. Configuration surface: 1..200 boundary is enforced by the service, not just documented.
  const config = loop.config;
  assert.ok(config && typeof config === 'object', 'service must expose its normalized configuration');
  assert.equal(config.iterations, 10, 'installed default iteration budget must be 10');
  assert.equal(ctx.reflect.get(SERVICE), loop, 'service must be a stable singleton on the real context');

  // 3. One real loop must execute the five-phase sequence and write KSDS state.
  const query = 'runtime-query-' + randomUUID();
  loop.start(query, { dataFiles: ['nft.h5ad'] });
  let state = loop.getState();
  assert.ok(state && state.query === query, 'start() must create a knowledge state bound to the query');
  assert.equal(loop.shouldContinue(), true, 'a fresh loop must want to continue');
  assert.equal(loop.nextIteration(), 1, 'iteration numbering must start at 1');

  loop.begin();
  state = loop.getState();
  assert.equal(state.iterations.length, 1, 'begin() must open exactly one iteration');
  assert.equal(state.iterations[0].phase, PHASES[0], 'iteration must start at the review phase');
  assert.equal(state.iterations[0].phaseIndex, 0);
  assert.equal(state.iterations[0].completed, false);

  loop.selectHypotheses(['H-1']);
  state = loop.getState();
  assert.deepEqual(state.iterations[0].selectedHypotheses, ['H-1'], 'selected hypotheses must be recorded in the iteration');

  for (let index = 1; index < PHASES.length; index += 1) {
    loop.advance();
    state = loop.getState();
    assert.equal(state.iterations[0].phase, PHASES[index], `advance() must move to "${PHASES[index]}"`);
    assert.equal(state.iterations[0].phaseIndex, index);
  }
  assert.throws(() => loop.advance(), /final phase/, 'advance() past the final phase must be rejected');

  loop.recordAnalysis({ id: 'A-1', label: 'analysis-1' });
  loop.recordLiterature({ query: 'literature-1', hits: ['PMID:1'] });
  loop.integrate([{ id: 'F-1', statement: 'finding-1', evidence: ['A-1'] }]);
  loop.complete();
  state = loop.getState();
  assert.deepEqual(
    {
      completed: state.iterations[0].completed,
      phase: state.iterations[0].phase,
      phaseIndex: state.iterations[0].phaseIndex,
      findings: state.findings.length,
      artifacts: state.artifacts.length,
      literature: state.iterations[0].literature.length,
    },
    { completed: true, phase: 'done', phaseIndex: PHASES.length, findings: 1, artifacts: 1, literature: 1 },
    'complete() must close the iteration and write findings/artifacts into the KSDS',
  );

  // 4. The remaining budget must be exhausted deterministically, then the loop must stop.
  while (loop.shouldContinue()) {
    runIteration(loop);
    assert.ok(loop.getState().iterations.length <= config.iterations, 'loop must never schedule beyond the configured budget');
  }
  state = loop.getState();
  assert.equal(state.iterations.length, config.iterations, 'loop must run exactly the configured number of iterations');
  assert.ok(state.iterations.every((it) => it.completed), 'every iteration must be completed');
  assert.equal(state.findings.length, config.iterations, 'one finding per iteration must be retained');
  assert.equal(state.artifacts.filter((a) => a.kind === 'analysis').length, config.iterations);
  assert.equal(loop.nextIteration(), null, 'no next iteration may be offered once the budget is exhausted');
  assert.equal(loop.shouldContinue(), false, 'shouldContinue() must be false at budget exhaustion');
  assert.throws(() => loop.begin(), /finished or stopped/, 'begin() after exhaustion must be rejected');
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(state)), 'KSDS must be JSON-serializable for persistence');

  // 5. Final report must be compiled from the KSDS.
  const report = loop.report();
  assert.equal(report.query, query);
  assert.equal(report.iterationsCompleted, config.iterations);
  assert.equal(report.iterationsRun, config.iterations);
  assert.equal(report.findings.length, config.iterations);
  assert.equal(report.stopped, false);
  assert.ok(Array.isArray(report.suggestedFollowUps), 'report must expose suggested follow-up experiments');
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(report)));

  // 6. Early stop must actually stop scheduling; the guard must be real, not cosmetic.
  loop.start('early-stop-' + randomUUID());
  assert.equal(loop.shouldContinue(), true);
  if (config.allowEarlyStop === false) {
    assert.throws(() => loop.stop('query answered'), /early stop is disabled/i, 'disabled early stop must fail explicitly');
  } else {
    loop.stop('query answered');
    state = loop.getState();
    assert.equal(state.stopped, true);
    assert.equal(state.stopReason, 'query answered');
    assert.equal(loop.shouldContinue(), false, 'a stopped loop must not schedule another iteration');
    assert.equal(loop.nextIteration(), null, 'a stopped loop must not offer a next iteration');
    assert.throws(() => loop.begin(), /finished or stopped/, 'begin() after stop must be rejected');
    assert.equal(loop.report().stopped, true, 'report must record that the loop stopped early');
  }

  // 7. Co-investigate feedback: either injected between iterations or explicitly disabled.
  loop.start('feedback-' + randomUUID());
  runIteration(loop);
  const feedback = 'runtime-feedback-' + randomUUID();
  if (config.coInvestigate === true) {
    loop.feedback(feedback);
    state = loop.getState();
    assert.equal(state.userFeedback.length, 1, 'feedback must be stored in the KSDS');
    assert.equal(state.userFeedback[0].text, feedback);
    assert.equal(state.userFeedback[0].iteration, 1, 'feedback must be attached to the iteration it follows');
    runIteration(loop);
    assert.equal(loop.getState().iterations.length, 2, 'the loop must continue after feedback');
    assert.equal(loop.report().userFeedback.length, 1, 'compiled report must carry co-investigate feedback');
  } else {
    assert.throws(() => loop.feedback(feedback), /co-investigate/i, 'disabled co-investigate mode must reject feedback explicitly');
    assert.match(protocol.text, /co-investigate mode is disabled/i, 'protocol must disclose the disabled mode');
  }

  // 8. Report skeleton still suggests follow-up work when the loop never integrated findings.
  loop.start('empty-' + randomUUID());
  const empty = loop.report();
  assert.equal(empty.findings.length, 0);
  assert.ok(empty.suggestedFollowUps.length >= 1, 'empty report must suggest additional iterations or data');
  assert.match(empty.suggestedFollowUps.join('\n'), /no findings recorded/i);
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.ok(entryId, 'entryId must be provided by the harness');
  assert.equal(role, 'orchestration', 'this entry declares the orchestration role');

  const loop = requireService(ctx, assert);
  const config = loop.config;
  assert.ok(config && Number.isInteger(config.iterations));

  const protocol = await assembledProtocol(ctx, assert);
  assertPhaseOrder(protocol.text, assert, 'assembled protocol');

  const tag = randomUUID().slice(0, 12);
  const query = `integration-query-${tag}`;
  const hypothesis = `H-${tag}`;
  const finding = `FINDING-${tag}`;
  const analysis = `ANALYSIS-${tag}`;
  const feedback = `FEEDBACK-${tag}`;
  let feedbackEnabled = false;

  const responses = Array.from({ length: 64 }, (_, index) => `observation ${index + 1} recorded`);

  await runTask({
    prompt: `Continue the existing OpenScientist investigation for ${query} and report what the knowledge state justifies.`,
    responses,
    before(agent) {
      assert.ok(agent && typeof agent === 'object', 'integration task must hand the check a real agent');
      const live = ctx.reflect.get(SERVICE);
      assert.ok(live, 'the real loop service must be available before the task starts');

      // Seed an in-progress iteration: the host must resume it, not replace it with static prompt text.
      live.start(query, { dataFiles: ['nft.h5ad'] });
      live.begin();
      live.selectHypotheses([hypothesis]);
      live.advance(); // execute-analysis
      live.recordAnalysis({ id: `A-${tag}`, label: analysis });
      live.advance(); // search-literature
      live.advance(); // integrate-findings
      live.integrate([{ id: `F-${tag}`, statement: finding, evidence: [`A-${tag}`] }]);
      if (config.coInvestigate === true) {
        live.feedback(feedback);
        feedbackEnabled = true;
      }
    },
    after(agent, { requests, events }) {
      assert.ok(agent && typeof agent === 'object', 'a real agent must be the task subject');
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'the real task must issue at least one model request');
      assert.ok(Array.isArray(events), 'real session events must be observed');

      const texts = requests.map(requestText);
      assertPhaseOrder(texts[0], assert, 'first real model request');

      // (a) The loop service must be exposed to the model through real host context, not a fake ctx.
      assert.ok(
        texts[0].includes(protocol.text),
        'assembled loop protocol must be materialized into the real first model request',
      );

      // (b) The knowledge state itself must reach the model: query alone is in the user prompt,
      // so require state-only tokens seeded through the real service before the turn.
      assert.ok(
        texts.some((text) => text.includes(hypothesis) && text.includes(finding)),
        `real model context must carry KSDS content (selected hypothesis ${hypothesis} and finding ${finding}); ` +
          'a static protocol section cannot satisfy this requirement',
      );
      if (feedbackEnabled) {
        assert.ok(
          texts.some((text) => text.includes(feedback)),
          `co-investigate feedback ${feedback} must be materialized into model-visible context`,
        );
      }

      // (c) The host must execute the loop during the real task: the state machine must advance by itself.
      const state = ctx.reflect.get(SERVICE).getState();
      assert.ok(state && Array.isArray(state.iterations), 'loop state must exist after the real task');
      const completedDuringTask = state.iterations.filter((it) => it.completed).length;
      assert.ok(
        completedDuringTask >= 1,
        'the host must complete at least one loop iteration during the real turn; ' +
          'a passive service leaves the seeded iteration untouched',
      );

      // (d) Loop decisions must drive scheduling: more than one real model request, and the
      // loop's own termination decision must stop the host exactly at the configured budget.
      assert.ok(
        requests.length >= 2,
        `the loop must drive more than one real model call within the task (observed ${requests.length}); ` +
          'a single static prompt with one completion is not orchestration',
      );
      assert.equal(
        state.iterations.length,
        config.iterations,
        'the host must execute exactly the configured number of loop iterations',
      );
      assert.ok(state.iterations.every((it) => it.completed), 'every scheduled iteration must be completed');
      assert.equal(
        ctx.reflect.get(SERVICE).shouldContinue(),
        false,
        'the loop must terminate at its configured budget and the host must stop scheduling turns',
      );
      assert.ok(
        state.findings.length >= 1,
        'the finding integrated through the real service must survive the host-driven iterations',
      );
      assert.ok(
        JSON.stringify(state).includes(finding),
        'state write-back must preserve the knowledge state across host-driven turns',
      );
    },
  });
}