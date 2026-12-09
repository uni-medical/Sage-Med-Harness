// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  makeExperience,
  makeHypothesis,
  induceHypothesis,
  buildCandidateSkill,
  assessCondition,
  reviewCandidate,
} from './index.mjs';

function makeFakeCtx() {
  const handlers = [];
  const provided = new Map();
  const ctx = {
    provide: (k, v) => provided.set(k, v),
    on: (evt, fn) => handlers.push({ evt, fn }),
  };
  const service = apply(ctx, { batchSize: 2 });
  return { ctx, service, handlers, provided };
}

test('plugin metadata', () => {
  assert.equal(name, 'drugharness-skill-evolution');
  assert.deepEqual(inject, []);
});

test('makeExperience normalizes and rejects invalid input', () => {
  const exp = makeExperience({ taskId: 't1', objective: 'screen', steps: [{ action: 'a', observation: { x: 1 } }] });
  assert.equal(exp.taskId, 't1');
  assert.equal(exp.steps.length, 1);
  assert.deepEqual(exp.steps[0].observation, { x: 1 });
  assert.throws(() => makeExperience({ taskId: '', objective: 'x' }), TypeError);
  assert.throws(() => makeExperience({ taskId: 't', objective: 'x', steps: [{}] }), TypeError);
  assert.throws(() => makeExperience(null), TypeError);
});

test('makeHypothesis requires a real behavior change', () => {
  const h = makeHypothesis({ goal: 'g', condition: 'c', currentAction: 'a0', recommendedAction: 'a1' });
  assert.equal(h.recommendedAction, 'a1');
  assert.throws(() => makeHypothesis({ goal: 'g', condition: 'c', currentAction: 'a', recommendedAction: 'a' }), /must differ/);
  assert.throws(() => makeHypothesis({ goal: '', condition: 'c', currentAction: 'a0', recommendedAction: 'a1' }), TypeError);
});

test('induceHypothesis returns null for empty or non-recurring batches', () => {
  assert.equal(induceHypothesis([]), null);
  const single = [makeExperience({ taskId: 't', objective: 'o', steps: [{ action: 'x', observation: 1 }] })];
  assert.equal(induceHypothesis(single), null);
});

test('induceHypothesis picks the recurring action and skips covered skills', () => {
  const batch = [
    makeExperience({ taskId: 't1', objective: 'o', steps: [{ action: 'validate', observation: 'ok' }] }),
    makeExperience({ taskId: 't2', objective: 'o', steps: [{ action: 'validate', observation: 'ok' }] }),
  ];
  const h = induceHypothesis(batch);
  assert.ok(h);
  assert.equal(h.recommendedAction, 'validate');
  assert.deepEqual(h.sources.sort(), ['t1', 't2']);
  const covered = induceHypothesis(batch, [], [{ recommendedAction: 'validate' }]);
  assert.equal(covered, null);
});

test('induceHypothesis records only the experiences that exhibit the recurring action', () => {
  // A session experience that merely produced events must never become a source
  // of the action that other tasks actually repeat.
  const sessionExperience = makeExperience({ taskId: 'session-1', objective: 'turn', steps: [{ action: 'respond', observation: { turn: 0, step: 0 } }] });
  const batch = [
    sessionExperience,
    makeExperience({ taskId: 't1', objective: 'screening', steps: [{ action: 'validate', observation: 'ok' }] }),
    makeExperience({ taskId: 't2', objective: 'screening', steps: [{ action: 'validate', observation: 'ok' }] }),
  ];
  const h = induceHypothesis(batch);
  assert.ok(h);
  assert.equal(h.recommendedAction, 'validate');
  assert.deepEqual(h.sources, ['t1', 't2']);
  assert.ok(h.condition.trim().length > 0);
  assert.notEqual(h.currentAction, h.recommendedAction);
});

test('buildCandidateSkill increments version and keeps parent link', () => {
  const h = makeHypothesis({ goal: 'g', condition: 'c', currentAction: 'a0', recommendedAction: 'a1' });
  const v1 = buildCandidateSkill(h, null);
  assert.equal(v1.version, 1);
  assert.equal(v1.parentId, null);
  assert.equal(v1.admitted, false);
  const v2 = buildCandidateSkill(h, v1);
  assert.equal(v2.version, 2);
  assert.equal(v2.parentId, v1.id);
  assert.throws(() => buildCandidateSkill(null), TypeError);
});

test('assessCondition maps visible state to supported/contradicted/unknown', () => {
  assert.equal(assessCondition('c1', { condition: 'c1' }), 'supported');
  assert.equal(assessCondition('c1', { contradicts: 'c1' }), 'contradicted');
  assert.equal(assessCondition('c1', { condition: 'other' }), 'unknown');
  assert.equal(assessCondition('c1', { contradicts: 'other' }), 'unknown');
  assert.equal(assessCondition('c1', null), 'unknown');
  assert.throws(() => assessCondition('', {}), TypeError);
});

test('reviewCandidate admits, defers, and rejects deterministically', () => {
  const base = buildCandidateSkill(makeHypothesis({ goal: 'g', condition: 'c', currentAction: 'a0', recommendedAction: 'a1', sources: ['s1'] }), null);
  const admitted = reviewCandidate(base, { knownSources: ['s1'] });
  assert.equal(admitted.decision, 'admit');
  const deferred = reviewCandidate(base, { knownSources: ['s2'] });
  assert.equal(deferred.decision, 'defer');
  const noSources = reviewCandidate({ ...base, sources: [] });
  assert.equal(noSources.decision, 'defer');
  const rejected = reviewCandidate({ ...base, recommendedAction: base.currentAction });
  assert.equal(rejected.decision, 'reject');
  const trialFail = reviewCandidate(base, { knownSources: ['s1'], trial: { run: () => ({ ok: false, detail: 'trial failed' }) } });
  assert.equal(trialFail.decision, 'defer');
  const trialThrow = reviewCandidate(base, { knownSources: ['s1'], trial: { run: () => { throw new Error('boom'); } } });
  assert.equal(trialThrow.decision, 'defer');
  assert.throws(() => reviewCandidate(null), TypeError);
});

test('apply registers a service and records experiences from session events', () => {
  const handlers = [];
  const provided = new Map();
  const ctx = {
    provide: (k, v) => provided.set(k, v),
    on: (evt, fn) => handlers.push({ evt, fn }),
  };
  const service = apply(ctx, { batchSize: 2 });
  assert.equal(provided.get('drugharnessSkillEvolution'), service);
  assert.equal(handlers.length, 1);
  assert.equal(handlers[0].evt, 'session/event');
  const session = { id: 's1' };
  handlers[0].fn(session, { type: 'turn/start' });
  handlers[0].fn(session, { type: 'step/end', data: { a: 1 } });
  handlers[0].fn(session, { type: 'turn/end', data: { done: true } });
  const exps = service.getExperiences();
  assert.equal(exps.length, 1);
  assert.equal(exps[0].taskId, 's1');
  assert.equal(exps[0].steps.length, 1);
});

test('session events keep real step payloads, tool identities and the task objective', () => {
  const { service, handlers } = makeFakeCtx();
  const emit = handlers[0].fn;
  const session = { id: 'sess-42' };
  emit(session, { type: 'turn/start', data: { turn: 0 } });
  emit(session, { type: 'user/message', data: { content: [{ type: 'text', text: 'Read the reference molecule record.' }] } });
  emit({ id: 'sess-42' }, { type: 'tool/call', data: { turn: 0, step: 0, callId: 'c1', name: 'read_file' } });
  emit(session, { type: 'step/end', data: { turn: 0, step: 0 } });
  emit(session, { type: 'tool/call', data: { turn: 0, step: 1, callId: 'c2', name: 'search' } });
  emit(session, { type: 'step/end', data: { turn: 0, step: 1 } });
  emit(session, { type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } });

  const exps = service.getExperiences();
  assert.equal(exps.length, 1);
  assert.equal(exps[0].taskId, 'sess-42');
  assert.equal(exps[0].objective, 'Read the reference molecule record.');
  assert.deepEqual(exps[0].steps.map((s) => s.action), ['tool:read_file', 'tool:search']);
  assert.deepEqual(exps[0].steps[0].observation, { turn: 0, step: 0 });
  assert.deepEqual(exps[0].steps[1].observation, { turn: 0, step: 1 });
  assert.deepEqual(exps[0].deliverable, { turn: 0, reason: { kind: 'completed' } });

  // A second turn of the same session is a second experience, not a rewrite.
  emit(session, { type: 'turn/start', data: { turn: 1 } });
  emit(session, { type: 'step/end', data: { turn: 1, step: 0 } });
  emit(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  assert.equal(service.getExperiences().length, 2);
  assert.equal(service.getExperiences()[1].objective, 'session turn');
  assert.deepEqual(service.getExperiences()[1].steps.map((s) => s.action), ['respond']);
});

test('service induction admits a candidate and records history', () => {
  const provided = new Map();
  const ctx = { provide: (k, v) => provided.set(k, v), on: () => {} };
  const service = apply(ctx, { batchSize: 4 });
  service.recordExperience({ taskId: 't1', objective: 'o', steps: [{ action: 'validate', observation: 'ok' }] });
  service.recordExperience({ taskId: 't2', objective: 'o', steps: [{ action: 'validate', observation: 'ok' }] });
  const result = service.runInduction({ knownSources: ['t1', 't2'] });
  assert.ok(result.hypothesis);
  assert.equal(result.review.decision, 'admit');
  assert.equal(service.getActiveVersion().recommendedAction, 'validate');
  assert.equal(service.getHistory().length, 1);
  const snap = service.snapshot();
  assert.equal(snap.counters.admittedCount, 1);
  assert.equal(snap.versions.length, 1);
});

test('service induction defers when sources are unverified and keeps active version', () => {
  const provided = new Map();
  const ctx = { provide: (k, v) => provided.set(k, v), on: () => {} };
  const service = apply(ctx, { batchSize: 4 });
  service.recordExperience({ taskId: 't1', objective: 'o', steps: [{ action: 'validate', observation: 'ok' }] });
  service.recordExperience({ taskId: 't2', objective: 'o', steps: [{ action: 'validate', observation: 'ok' }] });
  const result = service.runInduction({ knownSources: ['other'] });
  assert.equal(result.review.decision, 'defer');
  assert.equal(service.getActiveVersion(), null);
  assert.equal(service.snapshot().counters.deferredCount, 1);
});

test('service rejects invalid batch size and feedback', () => {
  const ctx = { provide: () => {}, on: () => {} };
  const service = apply(ctx);
  assert.throws(() => service.setBatchSize(0), TypeError);
  assert.throws(() => service.setBatchSize(1.5), TypeError);
  assert.throws(() => service.recordFeedback(null), TypeError);
  assert.throws(() => service.recordFeedback({ taskId: '' }), TypeError);
});

test('outcome feedback is written back to the experience, insights and history', () => {
  const ctx = { provide: () => {}, on: () => {} };
  const service = apply(ctx);
  service.recordExperience({ taskId: 'task-1', objective: 'o', steps: [{ action: 'deliver', observation: 'done' }] });
  const entry = service.recordFeedback({ taskId: 'task-1', outcome: { accepted: false }, note: 'readback mismatch' });
  assert.equal(entry.taskId, 'task-1');

  const exp = service.getExperiences().find((e) => e.taskId === 'task-1');
  assert.ok(exp);
  assert.deepEqual(exp.feedback.outcome, { accepted: false });
  assert.equal(exp.feedback.note, 'readback mismatch');
  assert.ok(service.getInsights().some((i) => i.action === 'outcome-feedback'));
  assert.ok(service.getHistory().some((h) => h.taskId === 'task-1'));

  // Feedback for an unknown task still has a home instead of being dropped.
  const orphan = service.recordFeedback({ taskId: 'task-2', outcome: { accepted: true } });
  assert.equal(orphan.taskId, 'task-2');
  assert.ok(service.getExperiences().some((e) => e.taskId === 'task-2' && e.feedback !== null));
  assert.deepEqual(service.getExperiences().filter((e) => e.taskId === 'task-2')[0].steps, []);
});

test('service exposes read-only condition assessment and candidate review', () => {
  const ctx = { provide: () => {}, on: () => {} };
  const service = apply(ctx);
  assert.equal(service.assessCondition('c1', { contradicts: 'c1' }), 'contradicted');
  assert.equal(service.assessCondition('c1', { condition: 'c1' }), 'supported');
  assert.equal(service.assessCondition('c1', {}), 'unknown');

  const candidate = buildCandidateSkill(
    makeHypothesis({ goal: 'g', condition: 'c', currentAction: 'a0', recommendedAction: 'a1', sources: ['t1'] }),
    null,
  );
  const review = service.reviewCandidate({ ...candidate, recommendedAction: candidate.currentAction }, { knownSources: ['t1'] });
  assert.equal(review.decision, 'reject');
  assert.ok(review.checks.some((c) => c.name === 'action-executable' && c.ok === false));

  // Read-only inspection must not admit, reject, count, or register a version.
  const snap = service.snapshot();
  assert.equal(snap.counters.admittedCount, 0);
  assert.equal(snap.counters.rejectedCount, 0);
  assert.equal(snap.versions.length, 0);
  assert.equal(snap.activeVersionId, null);
});

export async function runtimeCheck(ctx, assert, meta) {
  assert.ok(ctx, 'ctx is required');
  assert.equal(typeof ctx.sessions?.create, 'function', 'ctx.sessions.create must exist');
  const service = ctx.drugharnessSkillEvolution;
  assert.ok(service, 'drugharnessSkillEvolution service must be provided');

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session, 'session must be created');
  session.append('turn/start', { turn: 0 });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
  session.append('turn/end', { turn: 0 });

  const experiences = service.getExperiences();
  assert.ok(experiences.length >= 1, 'a real session turn must produce an experience record');
  const recorded = experiences[experiences.length - 1];
  assert.equal(recorded.taskId, session.id, 'the experience must bind the real session id');
  assert.equal(recorded.steps.length, 1, 'each real step/end must become one recorded step');
  assert.deepEqual(recorded.steps[0].observation, { turn: 0, step: 0 }, 'the recorded step keeps the real payload');
  assert.deepEqual(recorded.deliverable, { turn: 0 }, 'the deliverable comes from the real turn/end');

  service.recordExperience({ taskId: 'rc-1', objective: 'runtime check', steps: [{ action: 'validate', observation: 'ok' }] });
  service.recordExperience({ taskId: 'rc-2', objective: 'runtime check', steps: [{ action: 'validate', observation: 'ok' }] });
  const result = service.runInduction({ knownSources: ['rc-1', 'rc-2'] });
  assert.ok(result.hypothesis, 'induction must produce a hypothesis from recurring evidence');
  assert.deepEqual(result.hypothesis.sources, ['rc-1', 'rc-2'], 'only tasks that repeat the action support it');
  assert.equal(result.review.decision, 'admit', 'verified sources must admit the candidate');
  assert.equal(service.getActiveVersion().recommendedAction, 'validate');

  const deferred = service.runInduction({ knownSources: ['unrelated'] });
  assert.equal(deferred.review, null, 'covered skill must not produce a second candidate');

  const feedback = service.recordFeedback({ taskId: 'rc-1', outcome: { accepted: false }, note: 'runtime readback' });
  assert.equal(feedback.taskId, 'rc-1');
  const target = service.getExperiences().find((e) => e.taskId === 'rc-1');
  assert.ok(target && target.feedback !== null, 'feedback must be written back to the experience');

  assert.throws(() => service.setBatchSize(-1), TypeError);
  assert.throws(() => service.recordFeedback({}), TypeError);
}