// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeLlmReview,
  normalizeExpertReview,
  compareTracks,
  buildFeedback,
  summarizeEvents,
  createEvaluationStore,
  apply,
  LLM_DIMENSIONS,
  EXPERT_DIMENSIONS,
  DEFAULT_DISAGREEMENT_THRESHOLD,
} from './index.mjs';

const SERVICE_NAME = 'chemcrowDualTrackEval';

test('normalizeLlmReview accepts valid two-dimension review', () => {
  const r = normalizeLlmReview({ reviewerId: 'gpt-eval', scores: { taskCompletion: 8, reasoningCorrectness: 7 }, strengths: ['clear'], weaknesses: ['vague'], suggestions: ['cite sources'] });
  assert.equal(r.track, 'llm');
  assert.equal(r.scores.taskCompletion, 8);
  assert.equal(r.scores.reasoningCorrectness, 7);
  assert.deepEqual(r.strengths, ['clear']);
});

test('normalizeLlmReview rejects out-of-range score', () => {
  assert.throws(() => normalizeLlmReview({ reviewerId: 'x', scores: { taskCompletion: 11, reasoningCorrectness: 5 } }), RangeError);
  assert.throws(() => normalizeLlmReview({ reviewerId: 'x', scores: { taskCompletion: -1, reasoningCorrectness: 5 } }), RangeError);
});

test('normalizeLlmReview rejects missing dimension', () => {
  assert.throws(() => normalizeLlmReview({ reviewerId: 'x', scores: { taskCompletion: 5 } }), TypeError);
});

test('normalizeLlmReview rejects unexpected dimension', () => {
  assert.throws(() => normalizeLlmReview({ reviewerId: 'x', scores: { taskCompletion: 5, reasoningCorrectness: 5, chemicalCorrectness: 5 } }), TypeError);
});

test('normalizeLlmReview rejects empty reviewerId', () => {
  assert.throws(() => normalizeLlmReview({ reviewerId: '   ', scores: { taskCompletion: 5, reasoningCorrectness: 5 } }), TypeError);
});

test('normalizeExpertReview accepts valid three-dimension review', () => {
  const r = normalizeExpertReview({ reviewerId: 'chemist-1', scores: { chemicalCorrectness: 9, reasoningQuality: 8, taskCompletion: 7 } });
  assert.equal(r.track, 'expert');
  assert.equal(r.scores.chemicalCorrectness, 9);
});

test('normalizeExpertReview rejects non-numeric score', () => {
  assert.throws(() => normalizeExpertReview({ reviewerId: 'c', scores: { chemicalCorrectness: '9', reasoningQuality: 8, taskCompletion: 7 } }), TypeError);
});

test('compareTracks flags disagreement above threshold', () => {
  const llm = [normalizeLlmReview({ reviewerId: 'l', scores: { taskCompletion: 9, reasoningCorrectness: 9 } })];
  const expert = [normalizeExpertReview({ reviewerId: 'e', scores: { chemicalCorrectness: 3, reasoningQuality: 3, taskCompletion: 3 } })];
  const cmp = compareTracks({ llmReviews: llm, expertReviews: expert, disagreementThreshold: 2 });
  assert.equal(cmp.disagreements.length, 2);
  assert.equal(cmp.authoritativeTrack, 'expert');
  assert.equal(cmp.evidenceComplete, true);
});

test('compareTracks does not flag within threshold', () => {
  const llm = [normalizeLlmReview({ reviewerId: 'l', scores: { taskCompletion: 7, reasoningCorrectness: 7 } })];
  const expert = [normalizeExpertReview({ reviewerId: 'e', scores: { chemicalCorrectness: 7, reasoningQuality: 7, taskCompletion: 7 } })];
  const cmp = compareTracks({ llmReviews: llm, expertReviews: expert, disagreementThreshold: 2 });
  assert.equal(cmp.disagreements.length, 0);
});

test('compareTracks with only LLM track marks evidence incomplete', () => {
  const llm = [normalizeLlmReview({ reviewerId: 'l', scores: { taskCompletion: 5, reasoningCorrectness: 5 } })];
  const cmp = compareTracks({ llmReviews: llm, expertReviews: [] });
  assert.equal(cmp.evidenceComplete, false);
  assert.equal(cmp.authoritativeTrack, 'llm');
  assert.equal(cmp.expert.taskCompletion, null);
});

test('compareTracks rejects negative threshold', () => {
  assert.throws(() => compareTracks({ llmReviews: [], expertReviews: [], disagreementThreshold: -1 }), RangeError);
});

test('buildFeedback collects missing evidence', () => {
  const cmp = compareTracks({ llmReviews: [], expertReviews: [] });
  const fb = buildFeedback(cmp);
  assert.deepEqual(fb.missingEvidence, ['no LLM-track review', 'no expert-track review']);
  assert.equal(fb.evidenceComplete, false);
});

test('summarizeEvents counts turns, steps, tool calls and flattened tokens', () => {
  const events = [
    { type: 'turn/start' },
    { type: 'step/start' },
    { type: 'tool/call' },
    { type: 'step/end', usage: { inputTokens: 10, outputTokens: 5 } },
    { type: 'turn/end', usage: { inputTokens: 3, outputTokens: 2 } },
  ];
  const s = summarizeEvents(events);
  assert.equal(s.turns, 1);
  assert.equal(s.steps, 1);
  assert.equal(s.toolCalls, 1);
  assert.equal(s.inputTokens, 13);
  assert.equal(s.outputTokens, 7);
  assert.equal(s.totalTokens, 20);
});

test('summarizeEvents reads token usage from the real assistant/message event body', () => {
  const events = [
    { type: 'assistant/message', seq: 0, time: 0, data: { turn: 0, step: 0, usage: { inputTokens: 11, outputTokens: 7 } } },
  ];
  const s = summarizeEvents(events);
  assert.equal(s.inputTokens, 11);
  assert.equal(s.outputTokens, 7);
  assert.equal(s.totalTokens, 18);
});

test('summarizeEvents rejects non-array', () => {
  assert.throws(() => summarizeEvents(null), TypeError);
});

test('store records events and evaluates end-to-end', () => {
  const store = createEvaluationStore();
  store.recordEvent('s1', { type: 'turn/start' });
  store.addLlmReview('s1', { reviewerId: 'l', scores: { taskCompletion: 9, reasoningCorrectness: 8 } });
  store.addExpertReview('s1', { reviewerId: 'e', scores: { chemicalCorrectness: 4, reasoningQuality: 4, taskCompletion: 4 } });
  store.setFactualityCritical('s1', true);
  const result = store.evaluate('s1');
  assert.equal(result.sessionId, 's1');
  assert.equal(result.comparison.authoritativeTrack, 'expert');
  assert.equal(result.comparison.factualityCritical, true);
  assert.ok(result.comparison.disagreements.length > 0);
  assert.equal(result.usage.turns, 1);
});

test('store rejects empty sessionId', () => {
  const store = createEvaluationStore();
  assert.throws(() => store.recordEvent('', { type: 'x' }), TypeError);
});

test('apply registers service and observes session events', () => {
  const provided = {};
  const handlers = {};
  const fakeCtx = {
    provide: (n, s) => { provided[n] = s; },
    on: (evt, fn) => { handlers[evt] = fn; },
  };
  const svc = apply(fakeCtx, {});
  assert.ok(provided.chemcrowDualTrackEval);
  assert.equal(typeof handlers['session/event'], 'function');
  handlers['session/event']({ id: 'sess-1' }, { type: 'turn/start' });
  const result = svc.evaluate('sess-1');
  assert.equal(result.usage.turns, 1);
});

/**
 * Real-host self-check for the native contract probe.
 *
 * The native contract stage calls this with `(ctx, assert)` only — it does not
 * pass `{entryId, role}` (those helpers belong to the independent admission
 * stage). Never assert on those parameters here: doing so aborts verification
 * with `undefined !== 'evaluationFeedback'` before any mechanism is exercised.
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx required');
  assert.ok(ctx.sessions, 'ctx.sessions required');
  const service = ctx.reflect && typeof ctx.reflect.get === 'function'
    ? ctx.reflect.get(SERVICE_NAME)
    : undefined;
  assert.ok(service, SERVICE_NAME + ' service must be provided through ctx.provide');

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && session.id, 'session must have id');

  // Real host events: boundary markers plus the actual token-bearing event.
  session.append('turn/start', { turn: 0 });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('tool/call', {
    turn: 0,
    step: 0,
    callId: 'self-check-call-1',
    name: 'bash',
    arguments: JSON.stringify({ command: 'true', description: 'Noop self-check command' }),
  });
  session.append('assistant/message', {
    turn: 0,
    step: 0,
    message: {
      id: 'self-check-assistant-1',
      role: 'assistant',
      source: { kind: 'model', provider: 'deterministic-self-check', model: 'self-check-model' },
      content: [{ type: 'text', text: 'dual-track evidence recorded' }],
    },
    stream: [],
    usage: { inputTokens: 11, outputTokens: 7 },
  }, { surfaceOp: 'append' });
  session.append('step/end', { turn: 0, step: 0 });
  session.append('turn/end', { turn: 0, reason: { kind: 'completed' } });

  await new Promise((resolve) => setTimeout(resolve, 50));

  const afterEvents = service.evaluate(session.id);
  assert.equal(afterEvents.usage.turns, 1, 'observed exactly one real turn/start');
  assert.equal(afterEvents.usage.steps, 1, 'observed exactly one real step/start');
  assert.equal(afterEvents.usage.toolCalls, 1, 'observed exactly one real tool/call');
  assert.equal(afterEvents.usage.inputTokens, 11, 'input tokens come from assistant/message event.data.usage');
  assert.equal(afterEvents.usage.outputTokens, 7, 'output tokens come from assistant/message event.data.usage');
  assert.equal(afterEvents.usage.totalTokens, 18, 'total tokens are input+output for the observed events');

  const untouched = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.equal(service.evaluate(untouched.id).usage.turns, 0, 'events must not leak across real sessions');
  assert.equal(service.evaluate(untouched.id).usage.inputTokens, 0, 'token counters must not leak across real sessions');
  assert.equal(service.evaluate(session.id).usage.turns, 1, 'reading another session must not reset the recorded one');

  service.addLlmReview(session.id, { reviewerId: 'llm-eval', scores: { taskCompletion: 9, reasoningCorrectness: 9 } });
  service.addExpertReview(session.id, { reviewerId: 'expert-1', scores: { chemicalCorrectness: 3, reasoningQuality: 3, taskCompletion: 3 } });
  service.setFactualityCritical(session.id, true);

  const rejection = service.evaluate(session.id);
  assert.equal(rejection.comparison.authoritativeTrack, 'expert');
  assert.ok(rejection.comparison.disagreements.length >= 1, 'divergence detected between tracks');
  assert.equal(rejection.comparison.evidenceComplete, true);
  assert.equal(rejection.feedback.missingEvidence.length, 0);

  let rejected = false;
  try {
    service.addLlmReview(session.id, { reviewerId: 'bad', scores: { taskCompletion: 99, reasoningCorrectness: 1 } });
  } catch (err) {
    rejected = err instanceof RangeError;
  }
  assert.equal(rejected, true, 'out-of-range score must be rejected');

  let missingRejected = false;
  try {
    service.addExpertReview(session.id, { reviewerId: 'bad', scores: { chemicalCorrectness: 5 } });
  } catch (err) {
    missingRejected = err instanceof TypeError;
  }
  assert.equal(missingRejected, true, 'missing dimension must be rejected');

  const afterRejects = service.evaluate(session.id);
  assert.equal(afterRejects.comparison.llm.count, 1, 'rejected LLM review must not enter the aggregation');
  assert.equal(afterRejects.comparison.expert.count, 1, 'rejected expert review must not enter the aggregation');
}