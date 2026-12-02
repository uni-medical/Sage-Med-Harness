// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateCritique,
  validateRevision,
  computeLoopStats,
  rankBlindEvaluations,
  countCodeEnhancements,
  createLoopState,
  applyLoopEvent,
  computeConvergence,
  collectViolations,
  textOfContent,
  RECORD_TYPES,
  name,
  inject,
} from './index.mjs';

const AGENDA = ['q1', 'q2'];

const VALID_CRITIQUE = {
  id: 'crit-1',
  text: 'The draft omits error handling and does not justify the mutation ranking.',
  implementation: 'none',
  adherence: true,
  coveredQuestions: ['q1', 'q2'],
  suggestions: [
    'Add explicit error handling around the sequence input.',
    'Justify the mutation ranking against the agenda question.',
  ],
};

function feed(state, type, data, seq) {
  return applyLoopEvent(state, { type, data, seq: seq ?? 0 });
}

function fullRound() {
  const state = createLoopState();
  feed(state, RECORD_TYPES.answer, { text: 'Draft answer.', agendaQuestions: AGENDA }, 1);
  feed(state, RECORD_TYPES.critique, VALID_CRITIQUE, 2);
  feed(
    state,
    RECORD_TYPES.revision,
    { text: 'Revised answer.', addressesCritiqueId: 'crit-1' },
    3,
  );
  return state;
}

test('plugin metadata', () => {
  assert.equal(name, 'critic-loop-evaluator');
  assert.deepEqual(inject, []);
});

test('structured record types are plugin-owned ignorable records', () => {
  // Regression: these were bare `answer/submitted` style names before, which
  // the durable Session reader refuses as unknown non-ignorable events. The
  // state machine therefore never saw its own inputs in a real Profile.
  const grammar = /^plugin:[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/;
  assert.deepEqual(Object.keys(RECORD_TYPES), ['answer', 'critique', 'revision']);
  for (const type of Object.values(RECORD_TYPES)) {
    assert.match(type, grammar);
    assert.ok(
      type.startsWith('plugin:critic-loop-evaluator/'),
      `${type} must stay under the declared plugin namespace`,
    );
  }
  assert.equal(RECORD_TYPES.answer, 'plugin:critic-loop-evaluator/answer/submitted');
  assert.equal(RECORD_TYPES.critique, 'plugin:critic-loop-evaluator/critic/feedback');
  assert.equal(RECORD_TYPES.revision, 'plugin:critic-loop-evaluator/answer/revised');
});

test('validateCritique accepts a well-formed critique', () => {
  const r = validateCritique(
    {
      text: 'The answer omits error handling.',
      implementation: 'none',
      adherence: true,
      coveredQuestions: ['q1', 'q2'],
      suggestions: ['add try/except'],
    },
    { questions: ['q1', 'q2'] },
  );
  assert.equal(r.ok, true);
  assert.deepEqual(r.errors, []);
});

test('validateCritique rejects critic implementing the answer', () => {
  const r = validateCritique({
    text: 'Here is the fixed code.',
    implementation: 'provided',
    adherence: true,
    coveredQuestions: [],
    suggestions: ['x'],
  });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('must not implement')));
});

test('validateCritique rejects missing agenda coverage', () => {
  const r = validateCritique(
    {
      text: 'ok',
      implementation: 'none',
      adherence: true,
      coveredQuestions: ['q1'],
      suggestions: ['s'],
    },
    { questions: ['q1', 'q2'] },
  );
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('q2')));
});

test('validateCritique rejects empty text and non-object', () => {
  assert.equal(validateCritique(null).ok, false);
  const r = validateCritique({
    text: '   ',
    implementation: 'none',
    adherence: true,
    coveredQuestions: [],
    suggestions: ['s'],
  });
  assert.equal(r.ok, false);
});

test('validateRevision requires latest critique id', () => {
  assert.equal(validateRevision({ text: 'x', addressesCritiqueId: 'c1' }, 'c1').ok, true);
  assert.equal(validateRevision({ text: 'x', addressesCritiqueId: 'c0' }, 'c1').ok, false);
  assert.equal(validateRevision({ text: 'x' }, null).ok, false);
});

test('computeLoopStats counts invalid rounds', () => {
  const s = computeLoopStats([
    { kind: 'critique', valid: true },
    { kind: 'revision', valid: true },
    { kind: 'critique', valid: false },
    { kind: 'revision', valid: false },
  ]);
  assert.deepEqual(s, { critiques: 2, revisions: 2, invalidCritiques: 1, unaddressedRevisions: 1 });
});

test('rankBlindEvaluations ranks by mean rank', () => {
  const r = rankBlindEvaluations([
    {
      reviewer: 'a',
      rankings: {
        x: { accuracy: 3, creativity: 3, comprehensiveness: 3 },
        y: { accuracy: 1, creativity: 1, comprehensiveness: 1 },
      },
    },
  ]);
  assert.equal(r.ok, true);
  assert.equal(r.ranking[0].id, 'x');
  assert.equal(r.ranking[1].id, 'y');
});

test('rankBlindEvaluations rejects empty input', () => {
  assert.equal(rankBlindEvaluations([]).ok, false);
  assert.equal(rankBlindEvaluations(null).ok, false);
});

test('countCodeEnhancements computes net', () => {
  const r = countCodeEnhancements([
    { type: 'positive' },
    { type: 'positive' },
    { type: 'negative' },
  ]);
  assert.deepEqual(r, { ok: true, positive: 2, negative: 1, net: 1 });
  assert.equal(countCodeEnhancements([{ type: 'bogus' }]).ok, false);
});

// ---------- 声明事件契约的状态机 ----------

test('state machine records answer, critique and revision and converges', () => {
  const state = fullRound();
  assert.deepEqual(computeLoopStats(state.rounds), {
    critiques: 1,
    revisions: 1,
    invalidCritiques: 0,
    unaddressedRevisions: 0,
  });
  assert.equal(state.rounds.length, 3);
  assert.equal(state.rounds[0].kind, 'answer');
  assert.equal(computeConvergence(state), true);
});

test('state machine reads event.data, never event.payload', () => {
  const state = createLoopState();
  applyLoopEvent(state, {
    type: RECORD_TYPES.answer,
    payload: { text: 'payload answer', agendaQuestions: AGENDA },
    seq: 1,
  });
  applyLoopEvent(state, {
    type: RECORD_TYPES.critique,
    payload: VALID_CRITIQUE,
    seq: 2,
  });
  assert.equal(state.rounds[0].kind, 'answer');
  assert.equal(state.rounds[0].text, '', 'the payload answer text must not be read');
  assert.equal(state.rounds[1].kind, 'critique');
  assert.equal(state.rounds[1].valid, false, 'the payload critique must not be accepted');
});

test('critique before any submitted answer is a violation and never converges', () => {
  const state = createLoopState();
  feed(state, RECORD_TYPES.critique, VALID_CRITIQUE, 1);
  assert.deepEqual(computeLoopStats(state.rounds), {
    critiques: 1,
    revisions: 0,
    invalidCritiques: 1,
    unaddressedRevisions: 0,
  });
  assert.equal(computeConvergence(state), false);
});

test('invalid critiques stay recorded and later revision cannot erase the violation', () => {
  for (const [label, critique] of [
    ['empty text', { ...VALID_CRITIQUE, text: '   ' }],
    ['no suggestions', { ...VALID_CRITIQUE, suggestions: [] }],
    ['not adherent', { ...VALID_CRITIQUE, adherence: false }],
    ['missing coverage', { ...VALID_CRITIQUE, coveredQuestions: ['q1'] }],
    ['critic implemented', { ...VALID_CRITIQUE, implementation: 'provided' }],
  ]) {
    const state = createLoopState();
    feed(state, RECORD_TYPES.answer, { text: 'Draft answer.', agendaQuestions: AGENDA }, 1);
    feed(state, RECORD_TYPES.critique, critique, 2);
    assert.equal(computeLoopStats(state.rounds).invalidCritiques, 1, label);
    assert.equal(computeConvergence(state), false, label);
    feed(
      state,
      RECORD_TYPES.revision,
      { text: 'Revised answer.', addressesCritiqueId: critique.id },
      3,
    );
    assert.equal(computeConvergence(state), false, label);
    assert.equal(computeLoopStats(state.rounds).invalidCritiques, 1, label);
    assert.equal(
      state.rounds.filter((r) => r.kind === 'critique' && !r.valid).length,
      1,
      label,
    );
  }
});

test('revision must cite the latest valid critique id', () => {
  const state = createLoopState();
  feed(state, RECORD_TYPES.answer, { text: 'Draft.', agendaQuestions: AGENDA }, 1);
  feed(state, RECORD_TYPES.critique, { ...VALID_CRITIQUE, id: 'crit-a' }, 2);
  feed(state, RECORD_TYPES.critique, { ...VALID_CRITIQUE, id: 'crit-b' }, 3);
  feed(state, RECORD_TYPES.revision, { text: 'Revised.', addressesCritiqueId: 'crit-a' }, 4);
  assert.deepEqual(computeLoopStats(state.rounds), {
    critiques: 2,
    revisions: 1,
    invalidCritiques: 0,
    unaddressedRevisions: 1,
  });
  assert.equal(computeConvergence(state), false);
  feed(state, RECORD_TYPES.revision, { text: 'Revised again.', addressesCritiqueId: 'crit-b' }, 5);
  assert.equal(computeLoopStats(state.rounds).unaddressedRevisions, 1);
  assert.equal(computeConvergence(state), false);
});

test('a revision without a prior critique is unaddressed', () => {
  const state = createLoopState();
  feed(state, RECORD_TYPES.answer, { text: 'Draft.', agendaQuestions: AGENDA }, 1);
  feed(state, RECORD_TYPES.revision, { text: 'Revised.', addressesCritiqueId: 'crit-1' }, 2);
  assert.deepEqual(computeLoopStats(state.rounds), {
    critiques: 0,
    revisions: 1,
    invalidCritiques: 0,
    unaddressedRevisions: 1,
  });
  assert.equal(computeConvergence(state), false);
});

test('a real assistant message is the revision of a pending valid critique', () => {
  const state = createLoopState();
  feed(state, RECORD_TYPES.answer, { text: 'Draft.', agendaQuestions: AGENDA }, 1);
  feed(state, RECORD_TYPES.critique, VALID_CRITIQUE, 2);
  assert.equal(computeConvergence(state), false);
  applyLoopEvent(state, {
    type: 'assistant/message',
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Revised answer in light of the critique.' }],
      },
    },
    seq: 3,
  });
  assert.deepEqual(computeLoopStats(state.rounds), {
    critiques: 1,
    revisions: 1,
    invalidCritiques: 0,
    unaddressedRevisions: 0,
  });
  assert.equal(computeConvergence(state), true);
});

test('assistant message without a pending critique is not a revision', () => {
  const state = createLoopState();
  feed(state, RECORD_TYPES.answer, { text: 'Draft.', agendaQuestions: AGENDA }, 1);
  applyLoopEvent(state, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'First draft answer.' }] } },
    seq: 2,
  });
  assert.equal(computeLoopStats(state.rounds).revisions, 0);
  assert.equal(computeConvergence(state), false);
});

test('answer records are never violations', () => {
  const state = createLoopState();
  feed(state, RECORD_TYPES.answer, { text: 'Draft.', agendaQuestions: AGENDA }, 1);
  assert.deepEqual(collectViolations(state), []);
  feed(state, RECORD_TYPES.critique, VALID_CRITIQUE, 2);
  assert.deepEqual(collectViolations(state), []);
  const bad = createLoopState();
  feed(bad, RECORD_TYPES.answer, { text: 'Draft.', agendaQuestions: AGENDA }, 1);
  feed(bad, RECORD_TYPES.critique, { ...VALID_CRITIQUE, implementation: 'provided' }, 2);
  const violations = collectViolations(bad);
  assert.equal(violations.length, 1);
  assert.equal(violations[0].kind, 'critique');
  assert.ok(violations[0].errors.some((e) => e.includes('must not implement')));
});

test('textOfContent keeps only text blocks', () => {
  assert.equal(textOfContent('plain'), 'plain');
  assert.equal(
    textOfContent([
      { type: 'reasoning', text: 'hidden' },
      { type: 'text', text: 'visible' },
    ]),
    'visible',
  );
  assert.equal(textOfContent(null), '');
});

// ---------- 真实 DSH Profile 运行时检查 ----------

export async function runtimeCheck(ctx, assert, options = {}) {
  const bindings = options !== null && typeof options === 'object' ? options : {};
  // The native probe calls runtimeCheck(ctx, assert, {}) without a role or entry
  // id; validate those bindings only when the caller actually supplies them.
  if (bindings.role !== undefined) {
    assert.equal(bindings.role, 'evaluationFeedback', 'this runtime check is bound to the evaluationFeedback role');
  }
  if (bindings.entryId !== undefined) {
    assert.ok(
      typeof bindings.entryId === 'string' && bindings.entryId.length > 0,
      'a supplied entry id must be a non-empty string',
    );
  }
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires the real DSH context');
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'ctx.sessions.create is required');

  const service =
    ctx.reflect && typeof ctx.reflect.get === 'function'
      ? ctx.reflect.get('criticLoopEvaluator')
      : ctx.criticLoopEvaluator;
  assert.ok(service, 'the installed Profile must provide criticLoopEvaluator');
  for (const method of ['recordOf', 'summary', 'violations', 'isConverged']) {
    assert.equal(typeof service[method], 'function', `criticLoopEvaluator.${method} must be a query method`);
  }

  // Regression: structured inputs must be ignorable plugin extension records,
  // written with the host-fixed session SDK. Bare event names poison replay.
  assert.ok(
    ctx.loader && typeof ctx.loader.import === 'function',
    'ctx.loader.import is required to obtain the host session SDK',
  );
  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session');
  assert.equal(
    typeof sdk.appendPluginRecord,
    'function',
    'the host must expose appendPluginRecord for ignorable extension records',
  );
  if (sdk.KNOWN_SESSION_EVENT_TYPES instanceof Set) {
    for (const type of Object.values(RECORD_TYPES)) {
      assert.ok(
        !sdk.KNOWN_SESSION_EVENT_TYPES.has(type),
        `${type} must be plugin-owned state outside the released event vocabulary`,
      );
    }
  }
  const append = (session, type, data, label) => {
    const before = session.seq;
    sdk.appendPluginRecord(session, type, data);
    assert.ok(session.seq > before, `${label}: the extension record must enter the real Session log`);
  };

  const createSession = () => ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });

  const empty = createSession();
  assert.deepEqual(service.recordOf(empty), [], 'a fresh Session has no rounds');
  assert.deepEqual(
    service.summary(empty),
    { critiques: 0, revisions: 0, invalidCritiques: 0, unaddressedRevisions: 0 },
    'a fresh Session has zero loop counts',
  );
  assert.equal(service.violations(empty).length, 0, 'a fresh Session has no violations');
  assert.equal(service.isConverged(empty), false, 'a fresh Session is not converged');

  // answer -> valid critique -> revision, through real plugin records.
  const round = createSession();
  append(
    round,
    RECORD_TYPES.answer,
    {
      text: 'Draft answer: rank mutations with ESM, then validate with AlphaFold-Multimer.',
      agendaQuestions: AGENDA,
    },
    'round answer',
  );
  assert.ok(service.recordOf(round).length >= 1, 'the submitted answer must be recorded');
  assert.equal(service.isConverged(round), false, 'an answer alone must not converge');
  append(round, RECORD_TYPES.critique, VALID_CRITIQUE, 'round critique');
  assert.deepEqual(
    service.summary(round),
    { critiques: 1, revisions: 0, invalidCritiques: 0, unaddressedRevisions: 0 },
    'a valid critique is recorded and pending',
  );
  assert.equal(service.violations(round).length, 0, 'a valid critique is not a violation');
  append(
    round,
    RECORD_TYPES.revision,
    {
      text: 'Revised answer: add sequence validation and justify the ranking.',
      addressesCritiqueId: 'crit-1',
    },
    'round revision',
  );
  assert.deepEqual(
    service.summary(round),
    { critiques: 1, revisions: 1, invalidCritiques: 0, unaddressedRevisions: 0 },
    'the revision cites the pending critique',
  );
  assert.equal(service.isConverged(round), true, 'a complete valid round converges');
  assert.ok(service.recordOf(round).length >= 3, 'answer, critique and revision are all recorded');

  // Rejection path: a critic that implements the answer is a recorded violation.
  const bad = createSession();
  append(bad, RECORD_TYPES.answer, { text: 'Draft answer.', agendaQuestions: AGENDA }, 'bad answer');
  append(
    bad,
    RECORD_TYPES.critique,
    {
      id: 'crit-bad',
      text: 'Here is the fixed code.',
      implementation: 'provided',
      adherence: true,
      coveredQuestions: ['q1', 'q2'],
      suggestions: ['x'],
    },
    'bad critique',
  );
  const violations = service.violations(bad);
  assert.equal(violations.length, 1, 'the implemented answer is a violation');
  assert.ok(
    violations[0].errors.some((e) => e.includes('must not implement')),
    'the violation explains the implemented answer',
  );
  assert.equal(service.isConverged(bad), false, 'an invalid critique must not converge the loop');
  append(
    bad,
    RECORD_TYPES.revision,
    { text: 'Revised answer.', addressesCritiqueId: 'crit-bad' },
    'bad revision',
  );
  assert.ok(
    service.violations(bad).some((v) => v.kind === 'critique'),
    'a later revision must not erase the recorded critique violation',
  );
  assert.equal(service.isConverged(bad), false, 'a later revision must not converge an invalid round');

  // Per-Session isolation.
  const isolated = createSession();
  append(
    isolated,
    RECORD_TYPES.answer,
    { text: 'Another draft.', agendaQuestions: AGENDA },
    'isolated answer',
  );
  assert.equal(service.summary(isolated).critiques, 0, 'a new Session has its own state');
  assert.equal(service.isConverged(isolated), false, 'a new Session does not inherit convergence');
  assert.equal(service.isConverged(round), true, 'the converged Session keeps its own state');
}