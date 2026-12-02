// LOCKED: false
// LOCKED: false
/**
 * Self-tests for the GenoMAS evaluation-feedback loop plugin.
 *
 * Pure helpers are tested directly; `apply` is exercised against a minimal
 * context that mirrors the host surfaces the plugin uses (`ctx.provide` /
 * `ctx.reflect` idempotency, `ctx.loader.import` for the SDK plugin-record
 * writer, and `agent.inject` / `session.append` for deliveries). The Session
 * SDK itself is replaced by a recorder that mirrors `appendPluginRecord`'s
 * contract (ignorable records under `plugin:` with a real seq); the real SDK
 * is exercised by the host's own check, not here. `runtimeCheck` is the native
 * contract executed by the host inside a real DSH Profile and only uses the
 * injected `ctx`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULTS,
  PLUGIN_RECORD_PREFIX,
  addAttempt,
  addExpertConsultation,
  apply,
  applyReview,
  buildReviserContext,
  buildReviewerContext,
  canReview,
  createStepRecord,
  normalizeConfig,
  summarize,
} from './index.mjs';

const SERVICE_KEY = 'genomasReviewLoop';
const EVENT_PREFIX = 'genomas-review-loop/';
const PLUGIN_RECORD_TYPE = /^plugin:[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/u;

function fakeSession(id = 'fake-session') {
  const appends = [];
  return {
    id,
    appends,
    append(type, data) {
      appends.push({ type, data });
    },
  };
}

function userTexts(session) {
  return session.appends
    .filter((a) => a.type === 'user/message')
    .map((a) => a.data.content.map((b) => b.text).join('\n'));
}

/**
 * Recorder for the SDK surface the plugin depends on. It mirrors the contract
 * that matters here: the durable type must be a valid plugin-record name and
 * the committed record is marked `ignorable` with a numeric `seq`.
 */
function fakeSessionSdk() {
  const records = [];
  const sdk = {
    records,
    failWith: null,
    appendPluginRecord(session, type, data) {
      if (sdk.failWith) throw new Error(sdk.failWith);
      if (!PLUGIN_RECORD_TYPE.test(type)) {
        throw new TypeError('invalid plugin record type: ' + type);
      }
      const seq = records.length + 1;
      records.push({ session, type, data, ignorable: true, seq });
      return seq;
    },
  };
  return sdk;
}

function fakeCtx(sdk = fakeSessionSdk()) {
  const provided = new Map();
  const handlers = [];
  const ctx = {
    provide(key, value) {
      if (provided.has(key)) throw new Error('service "' + key + '" has been registered');
      provided.set(key, value);
    },
    reflect: {
      get(key) {
        return provided.get(key);
      },
    },
    on(evt, fn) {
      handlers.push([evt, fn]);
    },
    loader: {
      async import(specifier) {
        assert.equal(specifier, '@deepseek-ai/dsh-session');
        return sdk;
      },
    },
    agents: {
      get() {
        return undefined;
      },
    },
  };
  return { ctx, provided, handlers, sdk, records: sdk.records };
}

test('createStepRecord starts open with no attempts and rejects a bad step id', () => {
  const rec = createStepRecord('s1', 'geo-preprocess');
  assert.equal(rec.stepId, 's1');
  assert.equal(rec.actionUnit, 'geo-preprocess');
  assert.equal(rec.status, 'open');
  assert.deepEqual(rec.attempts, []);
  assert.deepEqual(rec.reviews, []);
  assert.throws(() => createStepRecord(''), /stepId/);
});

test('reviewer context keeps the current attempt and task history but drops same-step feedback', () => {
  let rec = createStepRecord('s1');
  rec = addAttempt(rec, { code: 'old-code' }, {});
  rec = applyReview(rec, { decision: 'rejected', suggestions: ['secret-suggestion'] }, {});
  rec = addAttempt(rec, { code: 'new-code' }, {});
  const view = buildReviewerContext(rec, {});
  assert.equal(view.priorReviewsExcluded, true);
  assert.equal(view.currentAttempt.code, 'new-code');
  assert.equal(view.taskHistory.length, 1);
  assert.equal(view.taskHistory[0].code, 'old-code');
  const dump = JSON.stringify(view);
  assert.ok(!dump.includes('secret-suggestion'), 'reviewer context must not leak same-step feedback');
  assert.equal('reviews' in view, false);
});

test('reviser context carries full history, feedback and the wrong-feedback caveat', () => {
  let rec = createStepRecord('s1');
  rec = addAttempt(rec, { code: 'old-code' }, {});
  rec = applyReview(rec, { decision: 'rejected', suggestions: ['renamed'] }, {});
  rec = addAttempt(rec, { code: 'new-code' }, {});
  const view = buildReviserContext(rec, {});
  assert.equal(view.currentAttempt.code, 'new-code');
  assert.equal(view.attempts.length, 2);
  assert.equal(view.reviews.length, 1);
  assert.deepEqual(view.reviews[0].suggestions, ['renamed']);
  assert.match(view.feedbackCaveat, /may occasionally be wrong|可能有误/i);
});

test('rejected reviews clamp the suggestion list to maxSuggestions', () => {
  let rec = createStepRecord('s1');
  rec = addAttempt(rec, { code: 'a' }, {});
  rec = applyReview(
    rec,
    { decision: 'rejected', suggestions: ['a', 'b', 'c', 'd', 'e'] },
    { maxSuggestions: 3 },
  );
  assert.equal(rec.reviews[0].suggestions.length, 3);
});

test('approval closes the step and blocks further review and attempts', () => {
  let rec = createStepRecord('s1');
  rec = addAttempt(rec, { code: 'a' }, {});
  rec = applyReview(rec, { decision: 'approved' }, {});
  assert.equal(rec.status, 'approved');
  assert.equal(rec.approvedAttempt, 1);
  assert.equal(canReview(rec, {}).allowed, false);
  assert.throws(() => addAttempt(rec, { code: 'b' }, {}), /approved|terminal/);
  assert.throws(() => applyReview(rec, { decision: 'approved' }, {}), /already-approved/);
});

test('rounds exhaust at maxReviewRounds and then refuse attempts', () => {
  let rec = createStepRecord('s1');
  rec = addAttempt(rec, { code: 'a' }, {});
  rec = applyReview(rec, { decision: 'rejected', suggestions: ['x'] }, { maxReviewRounds: 2 });
  assert.equal(rec.status, 'open');
  rec = addAttempt(rec, { code: 'b' }, { maxReviewRounds: 2 });
  rec = applyReview(rec, { decision: 'rejected', suggestions: ['y'] }, { maxReviewRounds: 2 });
  assert.equal(rec.status, 'exhausted');
  assert.equal(rec.rounds, 2);
  assert.equal(canReview(rec, { maxReviewRounds: 2 }).allowed, false);
  assert.throws(
    () => applyReview(rec, { decision: 'approved' }, { maxReviewRounds: 2 }),
    /rounds-exhausted/,
  );
  assert.throws(() => addAttempt(rec, { code: 'c' }, { maxReviewRounds: 2 }), /exhausted|terminal/);
});

test('a reviewer can reject a step before any code attempt, consuming one round', () => {
  let rec = createStepRecord('s1');
  rec = applyReview(rec, { decision: 'rejected', suggestions: ['plan the parse step'] }, { maxReviewRounds: 1 });
  assert.equal(rec.reviews.length, 1);
  assert.equal(rec.reviews[0].attempt, 0);
  assert.equal(rec.rounds, 1);
  assert.equal(rec.status, 'exhausted');
  assert.throws(() => addAttempt(rec, { code: 'late' }, { maxReviewRounds: 1 }), /exhausted|terminal/);
});

test('a rejection without suggestions is refused and does not consume a round', () => {
  let rec = createStepRecord('s1');
  rec = addAttempt(rec, { code: 'a' }, {});
  assert.throws(() => applyReview(rec, { decision: 'rejected', suggestions: [] }, {}), /suggestion/);
  assert.equal(rec.rounds, 0);
  assert.equal(rec.reviews.length, 0);
  assert.throws(() => applyReview(rec, { decision: 'maybe' }, {}), /decision/);
});

test('expert consultations stay on one thread and keep the error body', () => {
  let rec = createStepRecord('s1');
  rec = addExpertConsultation(rec, { phase: 'generate' });
  rec = addExpertConsultation(rec, { phase: 'debug', error: 'KeyError: gene_symbol' });
  assert.equal(rec.expertConsultations.length, 2);
  assert.equal(rec.expertConsultations[0].threadId, rec.expertConsultations[1].threadId);
  assert.equal(rec.expertConsultations[1].threadId, 'expert-s1');
  assert.equal(rec.expertConsultations[1].phase, 'debug');
  assert.equal(rec.expertConsultations[1].error, 'KeyError: gene_symbol');
});

test('summarize reports attempts, rejections and the approved attempt', () => {
  let rec = createStepRecord('s1');
  rec = addAttempt(rec, { code: 'a' }, {});
  rec = applyReview(rec, { decision: 'rejected', suggestions: ['x'] }, {});
  rec = addAttempt(rec, { code: 'b' }, {});
  rec = applyReview(rec, { decision: 'approved' }, {});
  const s = summarize(rec);
  assert.equal(s.rejections, 1);
  assert.equal(s.attempts, 2);
  assert.equal(s.status, 'approved');
  assert.equal(s.approvedAttempt, 2);
});

test('config clamping bounds rounds and code size, and truncation is observable', () => {
  const low = normalizeConfig({ maxReviewRounds: 0, maxCodeChars: 10, maxFeedbackChars: 1 });
  assert.equal(low.maxReviewRounds, 1);
  assert.equal(low.maxCodeChars, 100);
  assert.equal(low.maxFeedbackChars, 50);
  const high = normalizeConfig({ maxReviewRounds: 999, maxSuggestions: 99 });
  assert.equal(high.maxReviewRounds, 20);
  assert.equal(high.maxSuggestions, 10);
  assert.equal(DEFAULTS.maxReviewRounds, 3);

  const long = 'x'.repeat(150);
  const rec = addAttempt(createStepRecord('s1'), { code: long }, { maxCodeChars: 100 });
  assert.equal(rec.attempts[0].code.startsWith('x'.repeat(100)), true);
  assert.match(rec.attempts[0].code, /truncated 50 chars/);
  assert.equal(rec.attempts[0].code.includes('x'.repeat(101)), false);
  const view = buildReviewerContext(rec, { maxCodeChars: 100 });
  assert.equal(view.currentAttempt.code.startsWith('x'.repeat(100)), true);
  assert.match(view.currentAttempt.code, /truncated \d+ chars/);
});

test('apply provides the service once and publishes durable plugin records', async () => {
  const { ctx, provided, handlers, records } = fakeCtx();
  // cordis rejects a non-function effect, so an async apply must resolve to
  // undefined; the service is observable through ctx.provide/ctx.reflect.
  assert.equal(await apply(ctx, { maxReviewRounds: 2 }), undefined);
  const svc = provided.get(SERVICE_KEY);
  assert.ok(svc, 'apply must publish the service');
  assert.equal(handlers.length, 1);
  assert.equal(handlers[0][0], 'session/event');
  assert.equal(await apply(ctx, { maxReviewRounds: 2 }), undefined, 'second apply must not re-register');
  assert.equal(provided.get(SERVICE_KEY), svc, 'the first service stays active');

  const session = fakeSession();
  svc.beginStep('s1', 'unit');
  svc.submitAttempt('s1', { code: 'print(1)' }, session);
  svc.submitReview('s1', { decision: 'rejected', suggestions: ['fix it'] }, session);
  const events = svc.events();
  assert.ok(events.length >= 2);
  for (const event of events) assert.ok(event.type.startsWith(EVENT_PREFIX), event.type);
  const reviews = events.filter((e) => e.type === EVENT_PREFIX + 'review');
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].data.decision, 'rejected');
  assert.equal(reviews[0].data.round, 1);
  assert.equal(reviews[0].data.suggestions, 1);
  assert.equal(reviews[0].data.stepId, 's1');

  // Durable channel: only `plugin:` records, each ignorable with a real seq.
  assert.equal(records.length, 2, 'attempt + review must reach the durable channel');
  for (const record of records) {
    assert.equal(record.session, session);
    assert.ok(record.type.startsWith(PLUGIN_RECORD_PREFIX + '/'), record.type);
    assert.match(record.type, PLUGIN_RECORD_TYPE);
    assert.equal(record.ignorable, true);
    assert.equal(typeof record.seq, 'number');
  }
  const durableReview = records.find((r) => r.type === PLUGIN_RECORD_PREFIX + '/review');
  assert.equal(durableReview.data.decision, 'rejected');
  assert.equal(durableReview.data.round, 1);
  assert.equal(durableReview.data.status, 'open');
  assert.equal(durableReview.data.stepId, 's1');
  const durableAttempt = records.find((r) => r.type === PLUGIN_RECORD_PREFIX + '/attempt');
  assert.equal(durableAttempt.data.attempt, 1);
  assert.equal(durableAttempt.data.stepId, 's1');
  // The session log itself must never receive a raw custom event type.
  assert.equal(
    session.appends.some((a) => typeof a.type === 'string' && a.type.startsWith(EVENT_PREFIX)),
    false,
    'raw genomas-review-loop/* types break session replay',
  );
});

test('a broken durable channel fails loud instead of silently losing review state', async () => {
  // Missing Loader service: activation must fail, not fall back to raw events.
  const noLoader = {
    provide() {},
    reflect: { get() {} },
    on() {},
  };
  await assert.rejects(() => apply(noLoader, {}), /loader/);

  // SDK append failure: the service call must surface the error and must not
  // advance in-process state, so a caller cannot believe a review was stored.
  const sdk = fakeSessionSdk();
  const { ctx, provided } = fakeCtx(sdk);
  await apply(ctx, {});
  const svc = provided.get(SERVICE_KEY);
  svc.beginStep('s1', 'unit');
  sdk.failWith = 'session is sealed';
  const session = fakeSession();
  assert.throws(
    () => svc.submitAttempt('s1', { code: 'print(1)' }, session),
    /session is sealed/,
  );
  assert.equal(svc.summary('s1').attempts, 0, 'failed durable write must not advance state');

  // Without a real session there is nowhere replayable to write; refuse loudly.
  sdk.failWith = null;
  const fresh = fakeCtx(sdk);
  await apply(fresh.ctx, {});
  assert.throws(
    () => fresh.provided.get(SERVICE_KEY).submitAttempt('s1', { code: 'print(1)' }),
    /real session/,
  );
});

test('the loop writes reviewer isolation and reviser instruction into the real session', async () => {
  const { ctx, provided, records } = fakeCtx();
  await apply(ctx, { maxReviewRounds: 3 });
  const svc = provided.get(SERVICE_KEY);
  const session = fakeSession();
  svc.beginStep('s1', 'unit');
  svc.submitAttempt('s1', { code: 'old-code' }, session);
  svc.submitReview('s1', { decision: 'rejected', suggestions: ['use-a-helper'] }, session);
  svc.submitAttempt('s1', { code: 'new-code' }, session);

  const texts = userTexts(session);
  const forCurrent = texts.filter((t) => t.includes('new-code'));
  assert.ok(forCurrent.length >= 2, 'both a review request and a revision context are surfaced');
  const reviewRequest = forCurrent.filter((t) => /评审|review/i.test(t) && !t.includes('use-a-helper'));
  assert.equal(reviewRequest.length, 1, 'the reviewer packet must not see same-step feedback');
  assert.equal(reviewRequest[0].includes('old-code'), true, 'reviewer still sees task history');
  const revision = forCurrent.filter((t) => t.includes('use-a-helper'));
  assert.equal(revision.length, 1);
  assert.match(revision[0], /may occasionally be wrong|可能有误/i);
  assert.match(revision[0], /new-code/);

  // The first reviewer packet is also model-visible.
  assert.ok(texts.some((t) => t.includes('old-code') && /评审|review/i.test(t)));

  // Durable review state carries the decision and round for the host to replay.
  const reviewRecords = records.filter(
    (r) => r.type === PLUGIN_RECORD_PREFIX + '/review' && r.data.stepId === 's1',
  );
  assert.equal(reviewRecords.length, 1);
  assert.equal(reviewRecords[0].data.decision, 'rejected');
  assert.equal(reviewRecords[0].data.round, 1);
  assert.equal(reviewRecords[0].ignorable, true);
});

test('approval and exhaustion write a terminal instruction and refuse re-entry', async () => {
  const { ctx, provided, records } = fakeCtx();
  await apply(ctx, { maxReviewRounds: 1 });
  const svc = provided.get(SERVICE_KEY);
  const session = fakeSession();
  svc.beginStep('s1', 'unit');
  svc.submitAttempt('s1', { code: 'a' }, session);
  svc.submitReview('s1', { decision: 'approved' }, session);
  const closed = userTexts(session).filter((t) => /closed|终止/i.test(t));
  assert.equal(closed.length, 1);
  assert.match(closed[0], /approved/);
  assert.throws(() => svc.submitAttempt('s1', { code: 'b' }, session), /approved|terminal/);
  assert.equal(svc.canReview('s1').allowed, false);

  const session2 = fakeSession();
  svc.beginStep('s2', 'unit');
  svc.submitAttempt('s2', { code: 'a' }, session2);
  svc.submitReview('s2', { decision: 'rejected', suggestions: ['x'] }, session2);
  assert.equal(svc.summary('s2').status, 'exhausted');
  assert.throws(() => svc.requestReview('s2', session2), /exhaust/);
  assert.throws(() => svc.submitAttempt('s2', { code: 'b' }, session2), /exhausted|terminal/);
  assert.throws(() => svc.submitReview('s2', { decision: 'approved' }, session2), /exhaust/);

  // The durable record must expose the exhausted terminal state.
  const exhaustedRecord = records.find(
    (r) => r.type === PLUGIN_RECORD_PREFIX + '/review' && r.data.stepId === 's2',
  );
  assert.equal(exhaustedRecord.data.status, 'exhausted');
  assert.equal(exhaustedRecord.data.round, 1);
});

test('expert consultation publishes a shared thread and the error body', async () => {
  const { ctx, provided, records } = fakeCtx();
  await apply(ctx, {});
  const svc = provided.get(SERVICE_KEY);
  const session = fakeSession();
  svc.beginStep('s1', 'unit');
  svc.consultExpert('s1', { phase: 'generate' }, session);
  svc.consultExpert('s1', { phase: 'debug', error: 'KeyError: gene_symbol' }, session);
  const expert = svc.events().filter((e) => e.type === EVENT_PREFIX + 'expert');
  assert.equal(expert.length, 2);
  assert.equal(expert[0].data.threadId, expert[1].data.threadId);
  assert.equal(expert[1].data.phase, 'debug');
  assert.match(JSON.stringify(expert[1].data), /KeyError: gene_symbol/);
  assert.ok(userTexts(session).some((t) => t.includes('KeyError: gene_symbol')));

  // Durable expert records expose the same thread and the real error body.
  const expertRecords = records.filter((r) => r.type === PLUGIN_RECORD_PREFIX + '/expert');
  assert.equal(expertRecords.length, 2);
  assert.equal(expertRecords[0].data.threadId, expertRecords[1].data.threadId);
  assert.equal(expertRecords[1].data.phase, 'debug');
  assert.match(JSON.stringify(expertRecords[1].data), /KeyError: gene_symbol/);
});

test('service rejects unknown steps', async () => {
  const { ctx, provided } = fakeCtx();
  await apply(ctx, {});
  const svc = provided.get(SERVICE_KEY);
  assert.throws(() => svc.reviewerContext('nope'), /unknown step/);
  assert.throws(() => svc.submitReview('nope', { decision: 'approved' }), /unknown step/);
  assert.throws(() => svc.canReview('nope'), /unknown step/);
  assert.equal(svc.summary('nope'), null);
});

/**
 * Native contract executed inside a real DSH Profile: the host has already
 * installed the plugin, so the service is read from the live context. All
 * actions go through the real `ctx.sessions` session created below.
 */
export async function runtimeCheck(ctx, assert, meta) {
  assert.ok(ctx, 'ctx is required');
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'ctx.sessions.create is required');
  const role = meta && meta.role ? meta.role : 'evaluationFeedback';
  assert.equal(role, 'evaluationFeedback');

  let svc;
  try {
    svc = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get(SERVICE_KEY) : undefined;
  } catch {
    svc = undefined;
  }
  if (!svc) {
    await apply(ctx, {});
    svc = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get(SERVICE_KEY) : undefined;
  }
  assert.ok(svc, 'the host must expose the evaluation service');
  for (const method of [
    'beginStep',
    'submitAttempt',
    'submitReview',
    'reviewerContext',
    'reviserContext',
    'consultExpert',
    'canReview',
    'summary',
  ]) {
    assert.equal(typeof svc[method], 'function', 'missing contract method ' + method);
  }

  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', 'a real session is required');

  const maxRounds = svc.config.maxReviewRounds;
  assert.equal(Number.isInteger(maxRounds) && maxRounds >= 1 && maxRounds <= 20, true, 'round cap is bounded');

  const step = 'rc-' + (meta && meta.entryId ? meta.entryId : 'genomas') + '-' + Date.now();
  svc.beginStep(step, 'runtime-unit');
  svc.submitAttempt(step, { code: 'print(1)' }, session);
  const rctx = svc.reviewerContext(step);
  assert.equal(rctx.priorReviewsExcluded, true);
  assert.equal(rctx.currentAttempt.code, 'print(1)');

  svc.submitReview(step, { decision: 'rejected', suggestions: ['rename var'] }, session);
  const afterReject = svc.summary(step);
  assert.equal(afterReject.status, 'open');
  assert.equal(afterReject.rounds, 1);
  assert.equal(afterReject.rejections, 1);

  svc.submitAttempt(step, { code: 'print(2)' }, session);
  const vctx = svc.reviserContext(step);
  assert.equal(vctx.reviews.length, 1);
  assert.match(vctx.feedbackCaveat, /may occasionally be wrong|可能有误/i);
  assert.equal(vctx.currentAttempt.code, 'print(2)');

  svc.submitReview(step, { decision: 'approved' }, session);
  const done = svc.summary(step);
  assert.equal(done.status, 'approved');
  assert.equal(done.approvedAttempt, 2);
  assert.equal(svc.canReview(step).allowed, false);
  assert.throws(() => svc.submitAttempt(step, { code: 'print(3)' }, session), /approved|terminal/);

  const capStep = step + '-cap';
  svc.beginStep(capStep, 'runtime-cap');
  let performed = 0;
  for (let i = 0; i < maxRounds + 2; i += 1) {
    svc.submitAttempt(capStep, { code: 'attempt-' + (i + 1) }, session);
    svc.submitReview(capStep, { decision: 'rejected', suggestions: ['again'] }, session);
    performed += 1;
    if (svc.summary(capStep).status === 'exhausted') break;
  }
  assert.equal(performed, maxRounds);
  const capped = svc.summary(capStep);
  assert.equal(capped.status, 'exhausted');
  assert.equal(capped.rounds, performed);
  assert.equal(capped.rejections, performed);
  assert.throws(() => svc.submitReview(capStep, { decision: 'approved' }, session), /exhaust/);
  assert.throws(() => svc.submitAttempt(capStep, { code: 'nope' }, session), /exhausted|terminal/);

  const missing = step + '-missing';
  svc.beginStep(missing, 'runtime-missing');
  svc.submitAttempt(missing, { code: 'a' }, session);
  assert.throws(() => svc.submitReview(missing, { decision: 'rejected', suggestions: [] }, session), /suggestion/);
  assert.equal(svc.summary(missing).rounds, 0);

  svc.beginStep(step + '-expert', 'expert');
  svc.consultExpert(step + '-expert', { phase: 'generate' }, session);
  svc.consultExpert(step + '-expert', { phase: 'debug', error: 'KeyError: gene_symbol' }, session);

  const events = svc.events();
  assert.ok(events.length >= 6, 'expected recorded loop events, got ' + events.length);
  for (const event of events) assert.ok(event.type.startsWith(EVENT_PREFIX), event.type);
  assert.ok(events.some((e) => e.type === EVENT_PREFIX + 'review' && e.data.round === 1));
  const reviews = events.filter(
    (e) => e.type === EVENT_PREFIX + 'review' && JSON.stringify(e.data).includes(capStep),
  );
  assert.equal(reviews.length, performed);
  for (let index = 0; index < reviews.length; index += 1) {
    assert.equal(reviews[index].data.round, index + 1);
    assert.equal(reviews[index].data.decision, 'rejected');
    assert.equal(typeof reviews[index].data.status, 'string');
  }
  const experts = events.filter(
    (e) =>
      e.type === EVENT_PREFIX + 'expert' &&
      JSON.stringify(e.data).includes(step + '-expert'),
  );
  assert.equal(experts.length, 2);
  assert.equal(experts[0].data.threadId, experts[1].data.threadId);
  assert.equal(experts[1].data.phase, 'debug');
  assert.match(JSON.stringify(experts[1].data), /KeyError: gene_symbol/);

  // Durable replay: the host must be able to read the review state back from
  // the real session log. This is the contract the failed version violated:
  // raw `genomas-review-loop/*` events make validateStoredEvents reject the log.
  assert.ok(
    ctx.sessionQuery && typeof ctx.sessionQuery.readSession === 'function',
    'ctx.sessionQuery.readSession is required to verify replayable plugin records',
  );
  const snapshot = await ctx.sessionQuery.readSession(session.id);
  const logEvents = snapshot && Array.isArray(snapshot.events) ? snapshot.events : [];
  const pluginRecords = logEvents.filter(
    (event) => event && typeof event.type === 'string' && event.type.startsWith('plugin:'),
  );
  assert.ok(pluginRecords.length > 0, 'feedback state must be written as replayable plugin: records');
  const recordType = /^plugin:[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/u;
  for (const record of pluginRecords) {
    assert.equal(record.ignorable, true, 'plugin record must be ignorable: ' + record.type);
    assert.match(record.type, recordType);
    assert.equal(typeof record.seq, 'number', 'plugin record must carry a real seq');
  }
  assert.equal(
    logEvents.some((event) => typeof event.type === 'string' && event.type.startsWith(EVENT_PREFIX)),
    false,
    'the session log must not contain raw ' + EVENT_PREFIX + ' event types',
  );
  const durableReviews = pluginRecords.filter(
    (record) =>
      record.type === PLUGIN_RECORD_PREFIX + '/review' &&
      JSON.stringify(record.data).includes(capStep),
  );
  assert.equal(durableReviews.length, performed, 'one durable record per performed review round');
  for (let index = 0; index < durableReviews.length; index += 1) {
    assert.equal(durableReviews[index].data.round, index + 1);
    assert.equal(durableReviews[index].data.decision, 'rejected');
  }
  assert.equal(
    durableReviews.some((record) => record.data.status === 'exhausted'),
    true,
    'durable records must expose the exhausted terminal state',
  );
  const durableExperts = pluginRecords.filter(
    (record) =>
      record.type === PLUGIN_RECORD_PREFIX + '/expert' &&
      JSON.stringify(record.data).includes(step + '-expert'),
  );
  assert.equal(durableExperts.length, 2);
  assert.equal(durableExperts[0].data.threadId, durableExperts[1].data.threadId);
}