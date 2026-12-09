// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createAttempt,
  reflectRule,
  validateRule,
  refineRules,
  retrieveRules,
  addCase,
  checkPatientRecord,
  isDecisionRecord,
  apply,
  DECISION_RECORD_TYPE,
} from './index.mjs';

test('createAttempt marks correct and incorrect answers', () => {
  const ok = createAttempt({ task: 'diagnosis', question: 'q1', answer: 'Herpes Zoster', expected: 'herpes zoster' });
  assert.equal(ok.correct, true);
  const bad = createAttempt({ task: 'diagnosis', question: 'q1', answer: 'Chickenpox', expected: 'Herpes Zoster' });
  assert.equal(bad.correct, false);
});

test('createAttempt rejects invalid input', () => {
  assert.throws(() => createAttempt({ task: 'unknown', question: 'q', answer: 'a', expected: 'b' }));
  assert.throws(() => createAttempt({ task: 'diagnosis', question: '', answer: 'a', expected: 'b' }));
  assert.throws(() => createAttempt(null));
});

test('reflectRule produces a rule referencing wrong and right answers', () => {
  const attempt = createAttempt({ task: 'diagnosis', question: 'q', answer: 'Chickenpox', expected: 'Herpes Zoster' });
  const rule = reflectRule(attempt);
  assert.match(rule.text, /chickenpox/);
  assert.match(rule.text, /herpes zoster/);
  assert.equal(rule.validated, false);
});

test('reflectRule refuses correct attempts', () => {
  const attempt = createAttempt({ task: 'diagnosis', question: 'q', answer: 'x', expected: 'x' });
  assert.throws(() => reflectRule(attempt));
});

test('validateRule accepts when all matching samples agree', () => {
  const rule = reflectRule(createAttempt({ task: 'diagnosis', question: 'q', answer: 'chickenpox', expected: 'herpes zoster' }));
  const samples = [
    { question: 'patient has herpes zoster signs', answer: 'herpes zoster', expected: 'herpes zoster' },
  ];
  const verdict = validateRule(rule, samples);
  assert.equal(verdict.accepted, true);
  assert.equal(verdict.support, 1);
  assert.equal(verdict.total, 1);
});

test('validateRule rejects when a matching sample conflicts', () => {
  const rule = reflectRule(createAttempt({ task: 'diagnosis', question: 'q', answer: 'chickenpox', expected: 'herpes zoster' }));
  const samples = [
    { question: 'herpes zoster case', answer: 'chickenpox', expected: 'herpes zoster' },
  ];
  const verdict = validateRule(rule, samples);
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.reason, 'conflicting samples');
});

test('validateRule rejects when no samples match', () => {
  const rule = reflectRule(createAttempt({ task: 'diagnosis', question: 'q', answer: 'chickenpox', expected: 'herpes zoster' }));
  const verdict = validateRule(rule, [{ question: 'unrelated', answer: 'a', expected: 'a' }]);
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.reason, 'no matching samples');
});

test('refineRules dedupes and sorts deterministically', () => {
  const a = { id: '1', task: 'diagnosis', text: '  rule   b ' };
  const b = { id: '2', task: 'diagnosis', text: 'rule b' };
  const c = { id: '3', task: 'examination', text: 'rule a' };
  const out = refineRules([a, b, c]);
  assert.equal(out.length, 2);
  assert.equal(out[0].task, 'diagnosis');
  assert.equal(out[0].text, 'rule b');
  assert.equal(out[1].task, 'examination');
});

test('retrieveRules filters unvalidated and low-score rules', () => {
  const rules = [
    { id: 'r1', task: 'diagnosis', text: 'herpes zoster vesicular rash', validated: true },
    { id: 'r2', task: 'diagnosis', text: 'herpes zoster vesicular rash', validated: false },
    { id: 'r3', task: 'diagnosis', text: 'unrelated cardiology murmur', validated: true },
  ];
  const out = retrieveRules(rules, 'herpes zoster vesicular rash', { topK: 4, minScore: 0.1 });
  assert.equal(out.selected.length, 1);
  assert.equal(out.selected[0].id, 'r1');
  assert.ok(out.ignored.some((i) => i.id === 'r2' && i.reason === 'unvalidated'));
});

test('retrieveRules respects topK', () => {
  const rules = [
    { id: 'a', task: 'diagnosis', text: 'alpha beta', validated: true },
    { id: 'b', task: 'diagnosis', text: 'alpha gamma', validated: true },
  ];
  const out = retrieveRules(rules, 'alpha beta gamma', { topK: 1, minScore: 0 });
  assert.equal(out.selected.length, 1);
});

test('addCase only accepts correct attempts and dedupes', () => {
  const good = createAttempt({ task: 'diagnosis', question: 'q', answer: 'x', expected: 'x' });
  const bad = createAttempt({ task: 'diagnosis', question: 'q', answer: 'y', expected: 'x' });
  let base = addCase([], good);
  assert.equal(base.length, 1);
  base = addCase(base, good);
  assert.equal(base.length, 1);
  assert.throws(() => addCase(base, bad));
});

test('checkPatientRecord accepts a consistent record', () => {
  const knowledge = { 'Herpes Zoster': { symptoms: ['blisters', 'pain', 'rash'] } };
  const record = { disease: 'Herpes Zoster', severity: 'moderate', symptoms: ['blisters'], examinations: ['PCR'] };
  const out = checkPatientRecord(record, knowledge);
  assert.equal(out.ok, true);
  assert.deepEqual(out.problems, []);
});

test('checkPatientRecord rejects inconsistent records', () => {
  const knowledge = { 'Herpes Zoster': { symptoms: ['blisters'] } };
  const record = { disease: 'Herpes Zoster', severity: 'extreme', symptoms: ['cough'], examinations: [] };
  const out = checkPatientRecord(record, knowledge);
  assert.equal(out.ok, false);
  assert.ok(out.problems.includes('invalid severity'));
  assert.ok(out.problems.includes('missing examinations'));
  assert.ok(out.problems.includes('no symptom matches knowledge base'));
});

test('checkPatientRecord rejects unknown disease', () => {
  const out = checkPatientRecord({ disease: 'Unknown', severity: 'mild', symptoms: ['x'], examinations: ['y'] }, {});
  assert.equal(out.ok, false);
  assert.ok(out.problems.includes('disease not in knowledge base'));
});

test('isDecisionRecord accepts only the ignorable plugin record namespace', () => {
  assert.equal(DECISION_RECORD_TYPE, 'plugin:medagent-zero/decision');
  assert.equal(isDecisionRecord({ type: 'plugin:medagent-zero/decision', ignorable: true }), true);
  // The legacy name is an unknown required event and breaks native session replay.
  assert.equal(isDecisionRecord({ type: 'medagent-zero/decision' }), false);
  assert.equal(isDecisionRecord({ type: 'plugin:medagent-zero/other' }), false);
  assert.equal(isDecisionRecord(null), false);
});

test('apply exposes a service with snapshot', () => {
  const provided = {};
  const ctx = { provide: (k, v) => { provided[k] = v; }, on: () => {} };
  const svc = apply(ctx, { topK: 2 });
  assert.ok(provided.medagentZeroExperienceFeedback);
  const attempt = svc.recordAttempt({ task: 'diagnosis', question: 'q', answer: 'x', expected: 'x' });
  assert.equal(attempt.correct, true);
  const snap = svc.snapshot();
  assert.equal(snap.attempts, 1);
  assert.equal(snap.correct, 1);
  assert.equal(snap.cases, 1);
});

test('apply observes plugin audit records and ignores the legacy event name', () => {
  const listeners = [];
  const ctx = { provide: () => {}, on: (name, handler) => { listeners.push([name, handler]); } };
  const svc = apply(ctx);
  const sessionEvent = listeners.find(([name]) => name === 'session/event');
  assert.ok(sessionEvent, 'plugin must subscribe to session/event');
  const observe = sessionEvent[1];

  observe({ id: 's' }, {
    type: 'medagent-zero/decision',
    data: { task: 'diagnosis', question: 'q', answer: 'a', expected: 'b' },
  });
  assert.equal(svc.snapshot().attempts, 0, 'non-plugin event names are not observed');

  observe({ id: 's' }, {
    type: 'plugin:medagent-zero/decision',
    ignorable: true,
    data: {
      task: 'diagnosis',
      question: 'painful vesicular rash',
      answer: 'Chickenpox',
      expected: 'Herpes Zoster',
      samples: [{ question: 'herpes zoster rash', answer: 'Herpes Zoster', expected: 'Herpes Zoster' }],
    },
  });
  let snap = svc.snapshot();
  assert.equal(snap.attempts, 1);
  assert.equal(snap.correct, 0);
  assert.equal(snap.rules, 1);
  assert.equal(snap.cases, 0);

  observe({ id: 's' }, {
    type: 'plugin:medagent-zero/decision',
    ignorable: true,
    data: { task: 'diagnosis', question: 'other', answer: 'Same', expected: 'same' },
  });
  snap = svc.snapshot();
  assert.equal(snap.attempts, 2);
  assert.equal(snap.correct, 1);
  assert.equal(snap.cases, 1);

  observe({ id: 's' }, {
    type: 'plugin:medagent-zero/decision',
    ignorable: true,
    data: { task: 'neurosurgery', question: 'invalid', answer: 'x', expected: 'y' },
  });
  assert.equal(svc.snapshot().attempts, 2, 'malformed payloads are ignored');
});

export async function runtimeCheck(ctx, assert) {
  const svc = (typeof ctx.reflect?.get === 'function' && ctx.reflect.get('medagentZeroExperienceFeedback'))
    || ctx.medagentZeroExperienceFeedback;
  assert.ok(svc, 'service medagentZeroExperienceFeedback must be reachable on the real host');
  for (const method of ['recordAttempt', 'reflect', 'retrieve', 'checkPatient', 'snapshot']) {
    assert.equal(typeof svc[method], 'function', 'service must expose ' + method + '()');
  }

  const baseline = svc.snapshot();
  assert.equal(baseline.attempts, 0, 'fresh plugin instance starts with zero attempts');
  assert.equal(baseline.rules, 0, 'fresh plugin instance starts with an empty experience base');
  assert.equal(baseline.cases, 0, 'fresh plugin instance starts with an empty case base');

  // Observe real session events through the host's plugin-record contract.
  let session;
  const sdk = typeof ctx.loader?.import === 'function'
    ? await ctx.loader.import('@deepseek-ai/dsh-session')
    : undefined;
  const appendPluginRecord = sdk && (sdk.appendPluginRecord || (sdk.default && sdk.default.appendPluginRecord));

  if (typeof appendPluginRecord === 'function' && typeof ctx.sessions?.create === 'function') {
    session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
    assert.ok(session && typeof session.id === 'string', 'a real DSH session must be created');
    const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    await pause(20);
    appendPluginRecord(session, DECISION_RECORD_TYPE, {
      task: 'diagnosis',
      question: 'patient with blisters and pain',
      answer: 'Chickenpox',
      expected: 'Herpes Zoster',
      samples: [{ question: 'herpes zoster blisters', answer: 'Herpes Zoster', expected: 'Herpes Zoster' }],
    });
    await pause(10);
    appendPluginRecord(session, DECISION_RECORD_TYPE, {
      task: 'diagnosis',
      question: 'patient with blisters and pain',
      answer: 'Herpes Zoster',
      expected: 'hepatitis',
    });
    await pause(10);

    let snap = svc.snapshot();
    assert.equal(snap.attempts, 2, 'both plugin audit records must be observed via session/event');
    assert.equal(snap.correct, 0, 'one decision must be recorded as incorrect');
    assert.equal(snap.rules, 1, 'the reflected rule passing validation must enter the experience base');
    assert.equal(snap.cases, 0, 'incorrect decisions must not enter the case base');

    // The audit log must stay replayable by the native session query.
    if (typeof ctx.sessionQuery?.readSession === 'function') {
      const stored = await ctx.sessionQuery.readSession(session.id);
      const records = stored.events.filter((event) => event && event.type === DECISION_RECORD_TYPE);
      assert.equal(records.length, 2, 'native replay retains both audit records');
      for (const event of records) assert.equal(event.ignorable, true, 'audit records are marked ignorable');
    }
  } else {
    svc.recordAttempt({
      task: 'diagnosis',
      question: 'patient with blisters and pain',
      answer: 'Chickenpox',
      expected: 'Herpes Zoster',
    });
    svc.recordAttempt({
      task: 'diagnosis',
      question: 'patient with blisters and pain',
      answer: 'Herpes Zoster',
      expected: 'Herpes Zoster',
    });
    const snap = svc.snapshot();
    assert.equal(snap.attempts, 2, 'direct service calls are recorded');
    assert.equal(snap.correct, 1, 'one decision is correct');
    assert.equal(snap.cases, 1, 'the correct decision enters the case base');
  }

  const retrieved = svc.retrieve('herpes zoster blisters');
  assert.ok(retrieved.selected.length >= 1, 'validated rule must be retrievable');

  const rejected = svc.checkPatient(
    { disease: 'Herpes Zoster', severity: 'extreme', symptoms: ['cough'], examinations: [] },
    { 'Herpes Zoster': { symptoms: ['blisters'] } },
  );
  assert.equal(rejected.ok, false, 'inconsistent patient record must be rejected');
  assert.ok(rejected.problems.length > 0);

  assert.throws(() => svc.recordAttempt({ task: 'bogus', question: 'q', answer: 'a', expected: 'b' }));
  assert.throws(() => svc.checkPatient(null, { 'Herpes Zoster': { symptoms: ['blisters'] } }));

  const forged = svc.snapshot();
  forged.attempts = 0;
  forged.quality.checked = 0;
  assert.notEqual(svc.snapshot().attempts, 0, 'snapshots are independent copies');
}