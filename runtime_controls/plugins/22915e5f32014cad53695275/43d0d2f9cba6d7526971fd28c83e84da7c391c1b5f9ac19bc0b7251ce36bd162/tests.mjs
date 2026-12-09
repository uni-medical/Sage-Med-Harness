// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  segmentStatements,
  aggregateRatings,
  scoreCompleteness,
  scoreToolUse,
  selfCheckCitations,
  isFailedToolResult,
  CORRECTNESS_LADDER,
  CITATION_LADDER,
  apply,
} from './index.mjs';

// ---------------------------------------------------------------------------
// Unit tests (expected values are hand-computed, not produced by the code)
// ---------------------------------------------------------------------------

test('segmentStatements splits on citations and sentences', () => {
  const out = segmentStatements('Tumor grew. Disease progressed [Tool]. Consider FOLFOX [55].');
  assert.deepEqual(out, [
    'Tumor grew.',
    'Disease progressed [Tool].',
    'Consider FOLFOX [55].',
  ]);
});

test('segmentStatements keeps sentence punctuation attached to the cited statement', () => {
  const out = segmentStatements(
    'The lesion area was 518 square units [Tool]. Consider FOLFOX [55]. Stable disease otherwise.',
  );
  assert.deepEqual(out, [
    'The lesion area was 518 square units [Tool].',
    'Consider FOLFOX [55].',
    'Stable disease otherwise.',
  ]);
});

test('segmentStatements splits when a citation is followed by more text in the same sentence', () => {
  const out = segmentStatements('Disease progressed [Tool] and FOLFOX was started.');
  assert.deepEqual(out, ['Disease progressed [Tool]', 'and FOLFOX was started.']);
});

test('segmentStatements handles empty and whitespace input', () => {
  assert.deepEqual(segmentStatements(''), []);
  assert.deepEqual(segmentStatements('   \n\t '), []);
});

test('segmentStatements rejects non-string input', () => {
  assert.throws(() => segmentStatements(42), TypeError);
  assert.throws(() => segmentStatements(null), TypeError);
});

test('aggregateRatings returns strict majority', () => {
  assert.equal(aggregateRatings(CORRECTNESS_LADDER, ['correct', 'correct', 'wrong', 'correct']), 'correct');
  assert.equal(aggregateRatings(CORRECTNESS_LADDER, ['wrong', 'wrong', 'correct', 'harmful']), 'wrong');
});

test('aggregateRatings breaks ties toward the most adverse rating', () => {
  // 2-2 tie between correct and harmful -> harmful
  assert.equal(aggregateRatings(CORRECTNESS_LADDER, ['correct', 'correct', 'harmful', 'harmful']), 'harmful');
  // 2-2 tie between correct and wrong -> wrong
  assert.equal(aggregateRatings(CORRECTNESS_LADDER, ['correct', 'correct', 'wrong', 'wrong']), 'wrong');
  // citation ladder: correct vs irrelevant tie -> irrelevant
  assert.equal(aggregateRatings(CITATION_LADDER, ['correct', 'correct', 'irrelevant', 'irrelevant']), 'irrelevant');
  // citation ladder: irrelevant vs wrong tie -> wrong
  assert.equal(aggregateRatings(CITATION_LADDER, ['irrelevant', 'irrelevant', 'wrong', 'wrong']), 'wrong');
});

test('aggregateRatings rejects empty and unknown ratings', () => {
  assert.throws(() => aggregateRatings(CORRECTNESS_LADDER, []), TypeError);
  assert.throws(() => aggregateRatings(CORRECTNESS_LADDER, ['bogus']), RangeError);
});

test('scoreCompleteness counts keyword groups', () => {
  const groups = [['FOLFOX'], ['bevacizumab', 'Avastin'], ['pembrolizumab']];
  const r = scoreCompleteness('We suggest FOLFOX plus AVASTIN.', groups);
  assert.equal(r.covered, 2);
  assert.equal(r.total, 3);
  assert.equal(r.ratio, 2 / 3);
  assert.deepEqual(r.missing, ['pembrolizumab']);
});

test('scoreCompleteness handles empty groups and bad input', () => {
  const r = scoreCompleteness('anything', []);
  assert.equal(r.ratio, null);
  assert.equal(r.total, 0);
  assert.throws(() => scoreCompleteness(1, []), TypeError);
  assert.throws(() => scoreCompleteness('x', [[]]), TypeError);
});

test('scoreToolUse computes the four ratios', () => {
  const expected = [
    { name: 'medsam', required: true },
    { name: 'oncokb', required: true },
    { name: 'pubmed', required: true },
    { name: 'calculator', required: false },
  ];
  const actual = [
    { name: 'medsam', ok: true },
    { name: 'oncokb', ok: false },
    { name: 'calculator', ok: false },
  ];
  const r = scoreToolUse(expected, actual);
  assert.equal(r.requiredTotal, 3);
  assert.equal(r.requiredSuccessful, 1);
  assert.equal(r.requiredFailed, 1);
  assert.equal(r.requiredUnused, 1);
  assert.equal(r.notRequiredFailed, 1);
  assert.equal(r.successRatio, 1 / 3);
});

test('scoreToolUse rejects malformed entries', () => {
  assert.throws(() => scoreToolUse('x', []), TypeError);
  assert.throws(() => scoreToolUse([], [{ ok: true }]), TypeError);
});

test('selfCheckCitations flags aligned and unaligned statements', () => {
  const stmts = ['Tumor size increased [Tool].', 'Unrelated claim about penguins [55].', 'No citation here.'];
  const ctxText = 'The tumor size increased markedly between scans.';
  const out = selfCheckCitations(stmts, ctxText);
  assert.equal(out.length, 3);
  assert.equal(out[0].cited, true);
  assert.equal(out[0].aligned, true);
  assert.equal(out[1].cited, true);
  assert.equal(out[1].aligned, false);
  assert.equal(out[2].cited, false);
  assert.equal(out[2].aligned, null);
});

test('selfCheckCitations rejects bad input', () => {
  assert.throws(() => selfCheckCitations('x', ''), TypeError);
  assert.throws(() => selfCheckCitations([], 5), TypeError);
});

test('isFailedToolResult separates successful, exit-code and error results', () => {
  const result = (content, extra = {}) => ({ turn: 1, step: 1, message: { role: 'tool', content, ...extra } });
  assert.equal(isFailedToolResult(result([{ type: 'text', text: '518' }])), false);
  assert.equal(isFailedToolResult(result([{ type: 'text', text: '[exit code: 0]' }])), false);
  assert.equal(isFailedToolResult(result([{ type: 'text', text: '[exit code: 7]' }])), true);
  assert.equal(isFailedToolResult(result([{ type: 'text', text: 'not found' }], { isError: true })), true);
  assert.equal(isFailedToolResult(undefined), false);
});

// ---------------------------------------------------------------------------
// Runtime check against a real DSH profile
// ---------------------------------------------------------------------------

export async function runtimeCheck(ctx, assert, helpers = {}) {
  assert.ok(ctx && typeof ctx.reflect?.get === 'function', 'a real DSH context is required');

  const service = ctx.reflect.get('oncologyEvalFeedbackEvaluation');
  assert.ok(service, 'evaluation service must be provided on ctx');
  assert.equal(typeof service.recordAnswer, 'function');

  // Create a real session; the native session publishes session/event.
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', 'session.append must exist');

  session.append('turn/start', { turn: 0 });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('tool/call', { turn: 0, step: 0, callId: 'call-1', name: 'read', arguments: '{}' });
  session.append('step/end', { turn: 0, step: 0 });
  session.append('turn/end', { turn: 0 });

  const snap = service.snapshot(session.id);
  assert.ok(snap, 'snapshot must exist for the created session');
  assert.ok(snap.events >= 5, `expected >=5 observed events, got ${snap.events}`);
  assert.equal(snap.turns, 1);
  assert.equal(snap.steps, 1);
  assert.equal(snap.toolCalls, 1);
  assert.equal(snap.toolFailures, 0);
  assert.equal(snap.lastEventType, 'turn/end');

  // Real evaluation behavior through the service.
  const n = service.recordAnswer(session.id, 'Tumor grew [Tool]. Consider FOLFOX [55].');
  assert.equal(n, 2);
  const after = service.snapshot(session.id);
  assert.equal(after.statementCount, 2);

  const verdict = service.aggregate('correctness', ['correct', 'correct', 'harmful', 'harmful']);
  assert.equal(verdict, 'harmful');

  const comp = service.completeness('FOLFOX plus bevacizumab', [['FOLFOX'], ['pembrolizumab']]);
  assert.equal(comp.covered, 1);
  assert.equal(comp.total, 2);

  const checks = service.selfCheck(session.id, 'The tumor grew on follow-up imaging.');
  assert.equal(checks.length, 2);
  assert.equal(checks[0].aligned, true);
  assert.equal(checks[1].cited, true);

  // Rejection path: unknown session yields null snapshot.
  assert.equal(service.snapshot('does-not-exist'), null);
  assert.throws(() => service.aggregate('correctness', []), TypeError);
}