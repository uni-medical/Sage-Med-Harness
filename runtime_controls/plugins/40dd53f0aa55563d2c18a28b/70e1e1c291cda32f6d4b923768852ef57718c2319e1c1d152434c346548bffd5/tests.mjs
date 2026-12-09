// LOCKED: false
/**
 * Tests for healthcare-planner-orchestration.
 *
 * Two layers:
 * - `node --test` unit tests over the pure planner functions and over the
 *   plugin wiring (a minimal stand-in context records registrations and
 *   replays the `agent/inbox/claimed` event);
 * - `runtimeCheck(ctx, assert)`, which the DSH host calls against the *real*
 *   profile context after installing the plugin. It must read the already
 *   installed `healthcarePlanner` service instead of calling `apply` again,
 *   and it must only assert observable host behavior.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  planConsultation,
  runInquiryLoop,
  renderPlanSection,
  name,
  inject,
  apply,
  SERVICE_KEY,
  SECTION_NAME,
} from './index.mjs';

test('plugin exports expected metadata', () => {
  assert.equal(name, 'healthcare-planner-orchestration');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(typeof apply, 'function');
});

test('diagnosis task with insufficient info requests inquiry', () => {
  const plan = planConsultation({ latestMessage: 'I have a headache and fever.' });
  assert.equal(plan.task, 'diagnosis');
  assert.equal(plan.needsInquiry, true);
  assert.equal(plan.stopReason, 'insufficient-information');
  assert.equal(plan.emergency, null);
});

test('diagnosis task with sufficient coverage stops inquiry', () => {
  const plan = planConsultation({
    latestMessage: 'I have had a severe headache for 3 days, I am taking ibuprofen.',
  });
  assert.equal(plan.task, 'diagnosis');
  assert.equal(plan.needsInquiry, false);
  assert.equal(plan.stopReason, 'sufficient-information');
  assert.ok(plan.coverage.count >= 2);
});

test('explanation task answers directly', () => {
  const plan = planConsultation({ latestMessage: 'What does hypertension mean?' });
  assert.equal(plan.task, 'explanation');
  assert.equal(plan.needsInquiry, false);
  assert.equal(plan.stopReason, 'direct-answer');
});

test('recommendation task answers directly', () => {
  const plan = planConsultation({ latestMessage: 'What should I do to relieve a sore throat?' });
  assert.equal(plan.task, 'recommendation');
  assert.equal(plan.needsInquiry, false);
  assert.equal(plan.stopReason, 'direct-answer');
});

test('emergency cue stops inquiry regardless of task', () => {
  const plan = planConsultation({ latestMessage: 'I have chest pain and cannot breathe.' });
  assert.equal(plan.needsInquiry, false);
  assert.equal(plan.stopReason, 'emergency');
  assert.equal(plan.emergency, 'chest pain');
});

test('round budget exhaustion stops inquiry', () => {
  const plan = planConsultation(
    { latestMessage: 'I have a headache.', round: 4 },
    { maxRounds: 4 },
  );
  assert.equal(plan.task, 'diagnosis');
  assert.equal(plan.needsInquiry, false);
  assert.equal(plan.stopReason, 'round-budget-exhausted');
});

test('memory contributes to coverage', () => {
  const plan = planConsultation({
    latestMessage: 'It still hurts.',
    memory: ['I have had a dull ache in my stomach for 2 weeks.', 'I am taking omeprazole.'],
  });
  assert.equal(plan.task, 'diagnosis');
  assert.equal(plan.needsInquiry, false);
  assert.equal(plan.stopReason, 'sufficient-information');
});

test('rejects non-object input', () => {
  assert.throws(() => planConsultation(null), TypeError);
  assert.throws(() => planConsultation('text'), TypeError);
});

test('rejects empty latestMessage', () => {
  assert.throws(() => planConsultation({ latestMessage: '   ' }), TypeError);
  assert.throws(() => planConsultation({}), TypeError);
});

test('rejects non-array memory', () => {
  assert.throws(() => planConsultation({ latestMessage: 'hi', memory: 'x' }), TypeError);
});

test('rejects non-string memory entries', () => {
  assert.throws(() => planConsultation({ latestMessage: 'hi', memory: [1] }), TypeError);
});

test('runInquiryLoop stops when no question is produced', () => {
  const result = runInquiryLoop(
    { latestMessage: 'I have a headache.' },
    () => null,
    { maxRounds: 3 },
  );
  assert.equal(result.rounds, 0);
  assert.equal(result.transcript[0].stopped, 'no-question');
});

test('runInquiryLoop drives rounds until sufficient', () => {
  const result = runInquiryLoop(
    {
      latestMessage: 'I have a headache.',
      replies: [
        'It has lasted for 3 days.',
        'It is severe and I am taking aspirin.',
      ],
    },
    () => 'Can you tell me more?',
    { maxRounds: 4 },
  );
  assert.equal(result.finalPlan.needsInquiry, false);
  assert.equal(result.finalPlan.stopReason, 'sufficient-information');
  assert.ok(result.rounds >= 1);
});

test('runInquiryLoop rejects bad arguments', () => {
  assert.throws(() => runInquiryLoop(null, () => 'q'), TypeError);
  assert.throws(() => runInquiryLoop({ latestMessage: 'x' }, 'not-fn'), TypeError);
});

test('renderPlanSection produces readable text', () => {
  const plan = planConsultation({ latestMessage: 'What does anemia mean?' });
  const text = renderPlanSection(plan);
  assert.match(text, /task: explanation/);
  assert.match(text, /needsInquiry: false/);
});

test('renderPlanSection rejects non-object', () => {
  assert.throws(() => renderPlanSection(null), TypeError);
});

/** Minimal stand-in context that records plugin registrations. */
function createRecordingContext() {
  const provided = new Map();
  const sections = [];
  const handlers = new Map();
  const ctx = {
    provide(key, value) {
      provided.set(key, value);
    },
    on(event, handler) {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
    systemPrompt: {
      section(spec) {
        sections.push(spec);
        return () => {};
      },
    },
    reflect: {
      get(key) {
        return provided.get(key);
      },
    },
  };
  return { ctx, provided, sections, handlers };
}

function claimEvent(session, text) {
  return {
    agent: { session },
    message: {
      id: 'm1',
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    },
    turn: { id: 't1' },
  };
}

test('claimed user message drives the per-session prompt section', () => {
  const { ctx, provided, sections, handlers } = createRecordingContext();
  apply(ctx, { minCoverage: 2, maxRounds: 3 });

  const service = provided.get(SERVICE_KEY);
  assert.ok(service, 'apply must provide the healthcarePlanner service');
  assert.equal(service.config.minCoverage, 2);
  assert.equal(service.config.maxRounds, 3);

  const section = sections.find((s) => s.name === SECTION_NAME);
  assert.ok(section, 'apply must register the planner prompt section');
  assert.equal(section.order, 55);
  assert.equal(typeof section.text, 'function');

  const claim = handlers.get('agent/inbox/claimed');
  assert.equal(typeof claim, 'function', 'apply must subscribe to agent/inbox/claimed');

  const session = { id: 'session-a' };
  // Before the first claim the section is a non-empty placeholder, not a stale plan.
  const placeholder = section.text({ agent: { session } });
  assert.ok(placeholder.trim().length > 0);
  assert.doesNotMatch(placeholder, /task:\s/);

  claim(claimEvent(session, 'I have a headache and fever.'));

  const rendered = section.text({ agent: { session } });
  assert.match(rendered, /task: diagnosis/);
  assert.match(rendered, /needsInquiry: true/);
  assert.match(rendered, /stopReason: insufficient-information/);
  assert.equal(service.planFor(session).task, 'diagnosis');

  // A second Session never inherits the first one's plan.
  assert.equal(service.planFor({ id: 'session-b' }), null);

  // An emergency turn replaces the plan for that Session only.
  claim(claimEvent(session, 'I have chest pain and cannot breathe.'));
  const emergency = service.planFor(session);
  assert.equal(emergency.stopReason, 'emergency');
  assert.equal(emergency.emergency, 'chest pain');
  assert.match(section.text({ agent: { session } }), /emergency: chest pain/);
});

test('claimed messages without text leave the current plan untouched', () => {
  const { ctx, provided, handlers } = createRecordingContext();
  apply(ctx, { minCoverage: 2, maxRounds: 3 });
  const service = provided.get(SERVICE_KEY);
  const claim = handlers.get('agent/inbox/claimed');
  const session = { id: 'session-c' };

  claim(claimEvent(session, 'I have a headache and fever.'));
  claim({ agent: { session }, message: { id: 'm2', role: 'user', content: [] }, turn: {} });

  assert.equal(service.planFor(session).task, 'diagnosis');
});

test('live turns exhaust the inquiry round budget', () => {
  const { ctx, provided, handlers } = createRecordingContext();
  apply(ctx, { minCoverage: 2, maxRounds: 3 });
  const service = provided.get(SERVICE_KEY);
  const claim = handlers.get('agent/inbox/claimed');
  const session = { id: 'session-d' };

  const reasons = [];
  for (let i = 0; i < 4; i += 1) {
    claim(claimEvent(session, `I feel dizzy (turn ${i + 1}).`));
    reasons.push(service.planFor(session).stopReason);
  }

  assert.deepEqual(reasons, [
    'insufficient-information',
    'insufficient-information',
    'insufficient-information',
    'round-budget-exhausted',
  ]);
});

/**
 * Host-side runtime check.
 *
 * The profile has already activated the plugin when this runs, so the check
 * must observe the installed service and the assembled prompt instead of
 * calling `apply` again.
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx is required');
  assert.ok(ctx.systemPrompt, 'systemPrompt service must exist');
  assert.equal(typeof ctx.reflect?.get, 'function', 'reflect.get must exist');

  const service = ctx.reflect.get(SERVICE_KEY);
  assert.ok(service, 'the installed plugin must provide the healthcarePlanner service');
  assert.equal(typeof service.plan, 'function', 'service.plan must be a function');
  assert.equal(typeof service.runLoop, 'function', 'service.runLoop must be a function');
  assert.equal(typeof service.render, 'function', 'service.render must be a function');
  assert.ok(Number.isInteger(service.config?.minCoverage) && service.config.minCoverage >= 1,
    'service.config.minCoverage must be a positive integer');
  assert.ok(Number.isInteger(service.config?.maxRounds) && service.config.maxRounds >= 1,
    'service.config.maxRounds must be a positive integer');

  // Success path through the installed service.
  const plan = service.plan({ latestMessage: 'I have a headache and fever.' });
  assert.equal(plan.task, 'diagnosis');
  assert.equal(plan.needsInquiry, true);
  assert.equal(plan.stopReason, 'insufficient-information');
  assert.equal(plan.emergency, null);
  assert.deepEqual(plan.coverage.satisfied.filter((id) => id === 'location'), ['location']);
  assert.equal(plan.coverage.count, 1);
  assert.equal(plan.scores.diagnosis, 2);
  assert.deepEqual(service.plan({ latestMessage: 'I have a headache and fever.' }), plan,
    'the installed planner must be deterministic');

  const insufficient = service.plan({ latestMessage: 'I feel dizzy.' });
  assert.equal(insufficient.stopReason, 'insufficient-information');
  assert.equal(insufficient.coverage.count, 0);
  const exhausted = service.plan({ latestMessage: 'I feel dizzy.', round: service.config.maxRounds });
  assert.equal(exhausted.stopReason, 'round-budget-exhausted');
  assert.equal(exhausted.needsInquiry, false);
  assert.notEqual(insufficient.stopReason, exhausted.stopReason);

  // Emergency and direct-answer paths through the installed service.
  assert.equal(service.plan({ latestMessage: 'I have chest pain and cannot breathe.' }).emergency, 'chest pain');
  assert.equal(service.plan({ latestMessage: 'What does hypertension mean?' }).stopReason, 'direct-answer');

  // Loop driver through the installed service.
  const loop = service.runLoop({ latestMessage: 'I have a headache.' }, () => null);
  assert.equal(loop.rounds, 0);
  assert.equal(loop.transcript[0].stopped, 'no-question');
  assert.equal(loop.finalPlan.needsInquiry, true);

  // Rejection and missing-input paths.
  let threw = false;
  try {
    service.plan({ latestMessage: '   ' });
  } catch (err) {
    threw = err instanceof TypeError;
  }
  assert.equal(threw, true, 'empty message must be rejected');
  assert.equal(service.planFor(undefined), null, 'no session means no plan');

  // The host actually assembled our section, and it is non-empty without an agent.
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(assembled.sections), 'assembled.sections must be an array');
  const section = assembled.sections.find((s) => s.name === SECTION_NAME);
  assert.ok(section, 'the planner section must be present in the assembled prompt');
  assert.equal(typeof section.text, 'string');
  assert.ok(section.text.trim().length > 0, 'the planner section must not render empty');
  assert.match(section.text, /healthcare planner/i);
}