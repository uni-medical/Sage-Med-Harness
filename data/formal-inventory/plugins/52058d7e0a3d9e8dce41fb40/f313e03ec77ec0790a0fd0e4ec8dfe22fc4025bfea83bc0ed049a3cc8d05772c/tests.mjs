// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPipeline, anchorFor, bigramOverlap, numerals, isRepeatedMention, SERVICE_NAME } from './index.mjs';

const SERVICE_CANDIDATES = [SERVICE_NAME, 'medgraphPipeline', 'medgraph-pipeline', 'medgraphPipelineService', 'medgraph-pipeline-service'];

test('numerals extracts sorted numeric tokens', () => {
  assert.equal(numerals('dose 80 mg then 160 mg'), '160,80');
  assert.equal(numerals('no numbers'), '');
});

test('bigramOverlap is 1 for identical strings and 0 for disjoint', () => {
  assert.equal(bigramOverlap('valsartan', 'valsartan'), 1);
  assert.equal(bigramOverlap('abc', 'xyz'), 0);
  assert.equal(bigramOverlap('', 'abc'), 0);
});

test('repeated mention requires same status and same numerals', () => {
  const tail = { status: 'active', content: 'valsartan 80 mg daily (2024-01-12)' };
  assert.equal(isRepeatedMention(tail, { status: 'active', content: 'valsartan 80 mg daily (2024-02-01)' }), true);
  assert.equal(isRepeatedMention(tail, { status: 'active', content: 'valsartan 160 mg daily' }), false);
  assert.equal(isRepeatedMention(tail, { status: 'stopped', content: 'valsartan 80 mg daily' }), false);
});

test('medication chain appends and links supersedes', () => {
  const p = createPipeline();
  p.ingestSession({ sessionId: 's1', date: '2024-01-12', facts: [{ type: 'medication', subject: 'patient', entity: 'valsartan', content: 'valsartan 80 mg daily', status: 'active', date: '2024-01-12' }] });
  const added = p.ingestSession({ sessionId: 's2', date: '2024-06-03', facts: [{ type: 'medication', subject: 'patient', entity: 'valsartan', content: 'valsartan raised to 160 mg daily', status: 'dose_changed', date: '2024-06-02' }] });
  const snap = p.snapshot();
  assert.equal(snap.chains.length, 1);
  assert.equal(snap.chains[0].length, 2);
  assert.equal(added.length, 1);
  const r = p.answerQuestion({ question: 'valsartan', subject: 'patient' });
  assert.ok(/superseded/.test(r.evidence), 'the record replaced by the anchor must be rendered');
});

test('repeated mention does not create a new node', () => {
  const p = createPipeline();
  p.ingestSession({ sessionId: 's1', date: '2024-01-12', facts: [{ type: 'medication', subject: 'patient', entity: 'valsartan', content: 'valsartan 80 mg daily', status: 'active' }] });
  const added = p.ingestSession({ sessionId: 's2', date: '2024-02-01', facts: [{ type: 'medication', subject: 'patient', entity: 'valsartan', content: 'valsartan 80 mg daily', status: 'active' }] });
  assert.deepEqual(added, []);
  assert.equal(p.snapshot().chains[0].length, 1);
});

test('subject separation keeps relative facts out of patient retrieval', () => {
  const p = createPipeline();
  p.ingestSession({ sessionId: 's1', date: '2024-01-12', facts: [
    { type: 'medication', subject: 'patient', entity: 'valsartan', content: 'valsartan 80 mg daily', status: 'active' },
    { type: 'medication', subject: 'family:father', entity: 'valsartan', content: 'father valsartan 80 mg mornings', status: 'active' },
  ] });
  const r = p.answerQuestion({ question: 'valsartan dose', subject: 'patient' });
  assert.ok(!/father/.test(r.evidence));
  assert.ok(!/father/.test(r.profile));
  assert.ok(/valsartan/.test(r.evidence));
  const f = p.answerQuestion({ question: 'valsartan dose', subject: 'family:father' });
  assert.ok(/father/.test(f.evidence));
});

test('anchor reads medication chain at requested date', () => {
  const p = createPipeline();
  p.ingestSession({ sessionId: 's1', date: '2024-01-12', facts: [{ type: 'medication', subject: 'patient', entity: 'valsartan', content: 'valsartan 80 mg daily', status: 'active', date: '2024-01-12' }] });
  p.ingestSession({ sessionId: 's2', date: '2024-06-03', facts: [{ type: 'medication', subject: 'patient', entity: 'valsartan', content: 'valsartan raised to 160 mg daily', status: 'dose_changed', date: '2024-06-02' }] });
  const r = p.answerQuestion({ question: 'valsartan dose', askedAt: '2024-03-01' });
  const stateLine = r.evidence.split(/\r?\n/).find((line) => line.includes('2024-03-01'));
  assert.ok(stateLine, 'the state read at the asked date must be rendered with that date');
  assert.ok(/80 mg/.test(stateLine), 'the anchor at 2024-03-01 is the 80 mg record');
  assert.ok(!/160 mg/.test(stateLine), 'the later 160 mg record is not in force at 2024-03-01');
  assert.ok(/160 mg/.test(r.evidence), 'the matched chain tail (160 mg) stays visible next to the historical anchor');
});

test('lab anchor uses latest measurement by event date', () => {
  const p = createPipeline();
  p.ingestSession({ sessionId: 's1', date: '2024-03-21', facts: [{ type: 'lab', subject: 'patient', entity: 'nt-probnp', content: 'nt-probnp 1200', date: '2024-03-21' }] });
  p.ingestSession({ sessionId: 's2', date: '2024-05-23', facts: [{ type: 'lab', subject: 'patient', entity: 'nt-probnp', content: 'nt-probnp 1050', date: '2024-05-23' }] });
  p.ingestSession({ sessionId: 's3', date: '2024-09-01', facts: [{ type: 'lab', subject: 'patient', entity: 'nt-probnp', content: 'nt-probnp 870', date: '2024-02-01' }] });
  const r = p.answerQuestion({ question: 'nt-probnp', askedAt: '2024-06-01' });
  assert.ok(/1050/.test(r.evidence));
  const early = p.answerQuestion({ question: 'nt-probnp', askedAt: '2024-04-01' });
  const stateLine = early.evidence.split(/\r?\n/).find((line) => line.includes('2024-04-01'));
  assert.ok(stateLine && /1200/.test(stateLine), 'a later insertion with an older event date must not become the anchor');
});

test('safety facts are append-only and always in profile', () => {
  const p = createPipeline();
  p.ingestSession({ sessionId: 's1', date: '2024-02-04', facts: [{ type: 'safety', subject: 'patient', entity: 'aspirin', content: 'allergic to aspirin', safetyKind: 'allergy' }] });
  p.ingestSession({ sessionId: 's2', date: '2024-09-01', facts: [{ type: 'safety', subject: 'patient', entity: 'aspirin', content: 'allergic to aspirin', safetyKind: 'allergy' }] });
  const r = p.answerQuestion({ question: 'which antibiotic' });
  assert.ok(/aspirin/.test(r.profile));
  assert.equal(p.snapshot().safety, 2);
});

test('explicit date opens a full-day window with the state in force', () => {
  const p = createPipeline();
  p.ingestSession({ sessionId: 's1', date: '2024-01-12', facts: [
    { type: 'medication', subject: 'patient', entity: 'valsartan', content: 'valsartan 80 mg daily', status: 'active', date: '2024-01-12' },
  ] });
  p.ingestSession({ sessionId: 's2', date: '2024-03-21', facts: [
    { type: 'vital', subject: 'patient', entity: 'heart rate', content: 'heart rate 88 bpm', date: '2024-03-20' },
    { type: 'lab', subject: 'patient', entity: 'nt-probnp', content: 'nt-probnp 1200', date: '2024-03-21' },
  ] });
  const r = p.answerQuestion({ question: 'What was recorded on 2024-03-20?', subject: 'patient' });
  const windowLines = r.evidence.split(/\r?\n/).filter((line) => /^(date-window|in-force):/.test(line));
  assert.ok(windowLines.some((line) => line.includes('88 bpm')), 'the record of the named day belongs to the window');
  assert.ok(windowLines.some((line) => /in-force:.*80 mg/.test(line)), 'the medication state in force that day is added');
  assert.ok(!windowLines.some((line) => line.includes('1200')), 'a record of another day must not enter the window (no year-only match)');
});

test('causal neighbours resolve inside their own session and cap at four', () => {
  const p = createPipeline();
  p.ingestSession({ sessionId: 'm1', date: '2024-08-01', facts: [1, 2, 3, 4, 5, 6].map((i) => (
    { type: 'symptom', subject: 'family:mother', content: 'older note m1-' + i, status: 'reported', date: '2024-08-01' }
  )) });
  p.ingestSession({ sessionId: 'm2', date: '2024-11-21', facts: [
    ...[0, 1, 2, 3, 4, 5].map((i) => (
      { type: 'event', subject: 'family:mother', content: 'event marker zce' + i + ' detail', status: 'reported', date: '2024-11-21' }
    )),
    { type: 'symptom', subject: 'family:mother', content: 'cough zcs recurring at night', status: 'reported', date: '2024-11-21', causes: [0, 1, 2, 3, 4, 5] },
  ] });
  const r = p.answerQuestion({ question: 'cough zcs', subject: 'family:mother' });
  const found = [0, 1, 2, 3, 4, 5].filter((i) => r.evidence.includes('zce' + i));
  assert.equal(found.length, 4, 'exactly four causal neighbours come from the declaring session');
  assert.ok(found.every((i) => i < 4), 'the first four declared causes are attached');
});

test('invalid fact is rejected', () => {
  const p = createPipeline();
  assert.throws(() => p.ingestSession({ sessionId: 's1', facts: [{ type: 'medication', subject: 'patient' }] }), /content/);
  assert.throws(() => p.ingestSession({ sessionId: 's1', facts: [{ type: 'medication', subject: 'patient', content: 'x', date: '01/02/2024' }] }), /date/);
  assert.throws(() => p.answerQuestion({}), /question/);
  assert.throws(() => p.answerQuestion({ question: '   ' }), /question/);
});

test('anchorFor returns null for empty chain', () => {
  assert.equal(anchorFor([], '2024-01-01'), null);
});

function findService(ctx) {
  for (const name of SERVICE_CANDIDATES) {
    let value;
    try {
      value = ctx.get(name);
    } catch {
      value = undefined;
    }
    if (value && typeof value.ingestSession === 'function' && typeof value.answerQuestion === 'function') return value;
  }
  return undefined;
}

export async function runtimeCheck(ctx, assert) {
  const service = findService(ctx);
  assert.ok(service, 'a uniquely prefixed medgraph orchestration service must be provided by the plugin');
  service.ingestSession({ sessionId: 'rc-1', date: '2024-01-12', facts: [
    { type: 'medication', subject: 'patient', entity: 'valsartan', content: 'valsartan 80 mg daily', status: 'active', date: '2024-01-12' },
    { type: 'safety', subject: 'patient', entity: 'aspirin', content: 'allergic to aspirin', safetyKind: 'allergy', date: '2024-02-04' },
  ] });
  service.ingestSession({ sessionId: 'rc-2', date: '2024-06-03', facts: [
    { type: 'medication', subject: 'patient', entity: 'valsartan', content: 'valsartan raised to 160 mg daily', status: 'dose_changed', date: '2024-06-02' },
  ] });
  const r = service.answerQuestion({ question: 'valsartan dose', askedAt: '2024-03-01' });
  assert.ok(typeof r.memorySlot === 'string' && r.memorySlot.length > 0, 'memorySlot must be non-empty');
  assert.ok(/80 mg/.test(r.evidence), 'anchor at 2024-03-01 must be the 80 mg record');
  assert.ok(/160 mg/.test(r.evidence), 'the matched chain tail must stay visible');
  assert.ok(/aspirin/.test(r.profile), 'safety fact must appear in profile');
  assert.throws(() => service.answerQuestion({}), /question/);
}