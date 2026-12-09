// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  createMedGraphMemory,
  createMemoryService,
  __internal,
} from './index.mjs';

function session(sessionId, date, facts, turns = []) {
  return { sessionId, date, subject: 'patient', facts, turns };
}

function medFact(entity, content, date, status, extra = {}) {
  return { type: 'medication_status', subject: 'patient', entity, content, date, status, ...extra };
}

function safetyFact(entity, content, date, safetyKind) {
  return { type: 'safety', subject: 'patient', entity, content, date, safetyKind };
}

test('plugin exports name, inject and apply', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(typeof apply, 'function');
});

test('arabic numerals ignore dates and leading zeros', () => {
  assert.deepEqual(__internal.arabicNumerals('2024-01-12 dose 080 mg then 160'), ['80', '160']);
  assert.deepEqual(__internal.arabicNumerals('no numbers here'), []);
  assert.equal(__internal.numeralsCovered('80 mg daily', 'takes 80 mg daily since 2024-01-12'), true);
  assert.equal(__internal.numeralsCovered('080 mg daily', 'takes 80 mg daily since 2024-01-12'), true);
  assert.equal(__internal.numeralsCovered('160 mg daily', 'takes 80 mg daily'), false);
});

test('repeated mention updates tail instead of appending', () => {
  const memory = createMedGraphMemory();
  memory.addSession(session('s1', '2024-01-12', [medFact('valsartan', 'valsartan 80 mg daily', '2024-01-12', 'active')]));
  memory.addSession(session('s2', '2024-02-01', [medFact('valsartan', 'still valsartan 80 mg daily', '2024-02-01', 'active')]));
  const facts = memory.listFacts();
  assert.equal(facts.length, 1);
  assert.equal(facts[0].mentionCount, 2);
  assert.equal(facts[0].lastMentioned, '2024-02-01');
});

test('dose change appends and closes previous validity interval', () => {
  const memory = createMedGraphMemory();
  memory.addSession(session('s1', '2024-01-12', [medFact('valsartan', 'valsartan 80 mg daily', '2024-01-12', 'active')]));
  memory.addSession(session('s2', '2024-06-03', [medFact('valsartan', 'valsartan raised to 160 mg daily', '2024-06-02', 'dose_changed')]));
  const facts = memory.listFacts();
  assert.equal(facts.length, 2);
  assert.equal(facts[0].validityEnd, '2024-06-02');
  assert.equal(facts[1].supersedes, facts[0].id);
  assert.equal(facts[0].supersededBy, facts[1].id);
});

test('anchor reads the state in force at the question date', () => {
  const memory = createMedGraphMemory();
  memory.addSession(session('s1', '2024-01-12', [medFact('valsartan', 'valsartan 80 mg daily', '2024-01-12', 'active')]));
  memory.addSession(session('s2', '2024-06-03', [medFact('valsartan', 'valsartan raised to 160 mg daily', '2024-06-02', 'dose_changed')]));
  const early = memory.retrieve('What was the valsartan dose on 2024-03-01?');
  assert.equal(early.evidence.length, 1);
  assert.equal(early.evidence[0].anchor.content, 'valsartan 80 mg daily');
  const late = memory.retrieve('What was the valsartan dose on 2024-07-01?');
  assert.equal(late.evidence[0].anchor.content, 'valsartan raised to 160 mg daily');
  assert.equal(late.evidence[0].relation.content, 'valsartan 80 mg daily');
});

test('lab anchors use latest event date not later than question date', () => {
  const memory = createMedGraphMemory();
  memory.addSession(session('s1', '2024-03-21', [{ type: 'lab_result', subject: 'patient', entity: 'nt-probnp', content: 'NT-proBNP 1200 pg/mL', date: '2024-03-21', value: 1200, unit: 'pg/mL' }]));
  memory.addSession(session('s2', '2024-07-20', [{ type: 'lab_result', subject: 'patient', entity: 'nt-probnp', content: 'NT-proBNP 1000 pg/mL', date: '2024-07-20', value: 1000, unit: 'pg/mL' }]));
  const result = memory.retrieve('What was the NT-proBNP on 2024-05-01?');
  assert.equal(result.evidence[0].anchor.content, 'NT-proBNP 1200 pg/mL');
});

test('other people facts are stored but never retrieved for the patient', () => {
  const memory = createMedGraphMemory();
  memory.addSession(session('s1', '2024-01-12', [medFact('valsartan', 'valsartan 80 mg daily', '2024-01-12', 'active')]));
  memory.addSession(session('s2', '2024-01-20', [{ type: 'medication_status', subject: 'family:father', entity: 'valsartan', content: 'father takes valsartan 160 mg', date: '2024-01-20', status: 'active' }]));
  const result = memory.retrieve('valsartan dose');
  assert.equal(result.evidence.length, 1);
  assert.equal(result.evidence[0].matched.subject, 'patient');
  assert.equal(memory.listFacts().length, 2);
});

test('safety facts are append-only and always in the profile', () => {
  const memory = createMedGraphMemory();
  memory.addSession(session('s1', '2024-02-04', [safetyFact('aspirin', 'allergic to aspirin', '2024-02-04', 'allergy')]));
  memory.addSession(session('s2', '2024-03-01', [safetyFact('aspirin', 'allergic to aspirin', '2024-03-01', 'allergy')]));
  const safety = memory.listFacts().filter((f) => f.type === 'safety');
  assert.equal(safety.length, 2);
  const profile = memory.renderProfile();
  assert.ok(profile.includes('allergic to aspirin'));
  assert.ok(profile.includes('Memory cutoff: 2024-03-01'));
});

test('profile keeps safety text even when other sections exceed budget', () => {
  const memory = createMedGraphMemory();
  const many = [];
  for (let i = 0; i < 200; i += 1) {
    many.push({ type: 'condition', subject: 'patient', entity: `cond-${i}`, content: `condition number ${i} with a long descriptive sentence`, date: '2024-01-01', status: 'chronic' });
  }
  memory.addSession(session('s1', '2024-01-01', many));
  memory.addSession(session('s2', '2024-01-02', [safetyFact('co-trimoxazole', 'allergic to co-trimoxazole', '2024-01-02', 'allergy')]));
  const profile = memory.renderProfile();
  assert.ok(profile.includes('allergic to co-trimoxazole'));
  assert.ok(profile.length <= __internal.PROFILE_BUDGET + 200);
});

test('stopped medications are listed separately from active ones', () => {
  const memory = createMedGraphMemory();
  memory.addSession(session('s1', '2024-01-03', [medFact('ibuprofen', 'ibuprofen 200 mg as needed', '2024-01-03', 'active')]));
  memory.addSession(session('s2', '2024-01-05', [medFact('ibuprofen', 'stopped ibuprofen', '2024-01-05', 'stopped')]));
  const profile = memory.renderProfile();
  const stoppedIndex = profile.indexOf('Stopped medications:');
  assert.ok(stoppedIndex >= 0);
  assert.ok(profile.indexOf('stopped ibuprofen') > stoppedIndex);
});

test('causal neighbours are expanded up to the cap', () => {
  const memory = createMedGraphMemory();
  memory.addSession(session('s1', '2024-06-03', [
    { type: 'vital', subject: 'patient', entity: 'bp', content: 'BP 140/88', date: '2024-06-02' },
    medFact('valsartan', 'valsartan raised slightly', '2024-06-02', 'dose_changed', { causes: [0] }),
  ]));
  const result = memory.retrieve('valsartan raised');
  assert.ok(result.causal.some((f) => f.content === 'BP 140/88'));
  assert.ok(result.causal.length <= 4);
});

test('explicit year activates the date window channel', () => {
  const memory = createMedGraphMemory();
  memory.addSession(session('s1', '2024-03-20', [{ type: 'vital', subject: 'patient', entity: 'heart rate', content: 'heart rate 88', date: '2024-03-20' }]));
  memory.addSession(session('s2', '2023-03-20', [{ type: 'vital', subject: 'patient', entity: 'heart rate', content: 'heart rate 70', date: '2023-03-20' }]));
  const result = memory.retrieve('What was recorded in 2024?');
  assert.ok(result.window.some((f) => f.content === 'heart rate 88'));
  assert.ok(!result.window.some((f) => f.content === 'heart rate 70'));
});

test('a full date in the question narrows the date window to that day', () => {
  const memory = createMedGraphMemory();
  memory.addSession(session('s1', '2024-03-20', [
    { type: 'vital', subject: 'patient', entity: 'heart rate', content: 'heart rate 88', date: '2024-03-20' },
    { type: 'vital', subject: 'patient', entity: 'troponin', content: 'troponin negative', date: '2024-03-20' },
  ]));
  memory.addSession(session('s2', '2024-03-02', [{ type: 'vital', subject: 'patient', entity: 'bp', content: 'BP 145/90', date: '2024-03-02' }]));
  const result = memory.retrieve('What was recorded on 2024-03-20?');
  assert.deepEqual(result.window.map((f) => f.content).sort(), ['heart rate 88', 'troponin negative']);
  assert.ok(!result.window.some((f) => f.content === 'BP 145/90'), 'other days of the same year stay out of the day window');
});

test('invalid inputs are rejected', () => {
  const memory = createMedGraphMemory();
  assert.throws(() => memory.addSession({ date: '2024-01-01', facts: [] }), TypeError);
  assert.throws(() => memory.addSession(session('s1', '2024-13-01', [])), RangeError);
  assert.throws(() => memory.addSession(session('s1', '2024-01-01', [{ type: 'unknown', subject: 'patient', content: 'x' }])), TypeError);
  assert.throws(() => memory.addSession(session('s1', '2024-01-01', [{ type: 'safety', subject: 'patient', content: 'x', safetyKind: 'bogus' }])), TypeError);
  assert.throws(() => memory.retrieve(''), TypeError);
  memory.addSession(session('s1', '2024-01-01', []));
  assert.throws(() => memory.addSession(session('s1', '2024-01-02', [])), Error);
});

test('reciprocal rank fusion prefers items ranked by both lists', () => {
  const fused = __internal.reciprocalRankFusion([['a', 'b', 'c'], ['b', 'a']]);
  assert.deepEqual(fused.slice(0, 2).sort(), ['a', 'b']);
  assert.equal(fused[2], 'c');
});

test('retrieval resolves fused keys to units (regression)', () => {
  const memory = createMedGraphMemory();
  memory.addSession(session('s1', '2024-01-12', [medFact('valsartan', 'valsartan 80 mg daily', '2024-01-12', 'active', { turn: 1 })], ['They kept me on valsartan 80 mg.']));
  memory.addSession(session('s2', '2024-06-03', [medFact('valsartan', 'valsartan raised to 160 mg daily', '2024-06-02', 'dose_changed', { turn: 1 })], ['The clinic raised my valsartan to 160 mg.']));
  assert.doesNotThrow(() => memory.retrieve('valsartan dose'));
  const result = memory.retrieve('valsartan dose');
  assert.equal(result.evidence.length, 1);
  assert.equal(result.evidence[0].matched.entity, 'valsartan');
  assert.equal(result.sourceWindows.length, 2);
});

test('retrieval admits only units that match the question', () => {
  const memory = createMedGraphMemory();
  memory.addSession(session('s1', '2024-01-12', [
    medFact('valsartan', 'valsartan 80 mg daily', '2024-01-12', 'active'),
    { type: 'vital', subject: 'patient', entity: 'bp', content: 'BP 140/88', date: '2024-01-12' },
  ]));
  const focused = memory.retrieve('valsartan dose');
  assert.equal(focused.evidence.length, 1);
  assert.equal(focused.evidence[0].matched.entity, 'valsartan');
  const unrelated = memory.retrieve('weather forecast tomorrow');
  assert.equal(unrelated.evidence.length, 0);
});

test('the dense channel can admit a unit BM25 misses', () => {
  const memory = createMedGraphMemory();
  memory.addSession(session('s1', '2024-03-21', [{ type: 'lab_result', subject: 'patient', entity: 'nt-probnp', content: 'NT-proBNP 1200 pg/mL', date: '2024-03-21' }]));
  const result = memory.retrieve('NTproBNP');
  assert.equal(result.evidence.length, 1);
  assert.ok(result.evidence[0].anchor.content.includes('1200'));
});

test('source windows cover the anchor turn and the anchor marker is always rendered', () => {
  const memory = createMedGraphMemory();
  memory.addSession(session('s1', '2024-01-12', [medFact('valsartan', 'valsartan 80 mg daily', '2024-01-12', 'active', { turn: 1 })], ['They kept me on valsartan 80 mg, one tablet a day.']));
  memory.addSession(session('s2', '2024-06-03', [medFact('valsartan', 'valsartan raised to 160 mg daily', '2024-06-02', 'dose_changed', { turn: 1 })], ['The clinic raised my valsartan to 160 mg.']));
  const early = memory.retrieve('What was the valsartan dose on 2024-03-01?');
  assert.equal(early.evidence.length, 1);
  assert.ok(early.sourceWindows.some((w) => w.text.includes('valsartan 80 mg')));
  const text = memory.renderEvidence(early);
  assert.match(text, /\[matched\]/);
  assert.match(text, /\[anchor\]/);
  assert.match(text, /valsartan 80 mg daily/);
});

test('service renders evidence only while a question is pending', () => {
  const store = createMedGraphMemory();
  const service = createMemoryService(store);
  assert.equal(typeof service.addSession, 'function');
  service.addSession(session('s1', '2024-02-04', [safetyFact('aspirin', 'allergic to aspirin', '2024-02-04', 'allergy')]));
  assert.equal(service.evidence(), '');
  assert.equal(service.pendingQuestion(), null);
  service.setQuestion('aspirin allergy');
  assert.match(service.evidence(), /aspirin/);
  service.setQuestion(null);
  assert.equal(service.evidence(), '');
  assert.throws(() => service.setQuestion('   '), TypeError);
});

test('apply rejects a missing ctx', () => {
  assert.throws(() => apply(null), TypeError);
});

/**
 * Resolve the service the plugin registered. The plugin's apply already ran on this
 * live context; calling apply again would (correctly) fail on the duplicate
 * registration, so the check must never re-apply the plugin.
 */
function findMemoryService(ctx) {
  if (typeof ctx.get === 'function') {
    for (const key of ['medgraphMemory', 'medgraphMemory:service']) {
      const value = ctx.get(key, false);
      if (value) return value;
    }
  }
  if (ctx.medgraphMemory) return ctx.medgraphMemory;
  for (const key of Reflect.ownKeys(ctx)) {
    if (typeof key === 'string' && /medgraph/i.test(key)) {
      const value = ctx[key];
      if (value && typeof value.addSession === 'function') return value;
    }
  }
  return null;
}

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtime ctx is required');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'systemPrompt.assemble is required');
  const service = findMemoryService(ctx);
  assert.ok(service, 'medgraphMemory service must be provided by the loaded plugin, not by re-running apply');
  assert.equal(typeof service.addSession, 'function');
  assert.equal(typeof service.retrieve, 'function');
  assert.equal(typeof service.facts, 'function');
  assert.equal(typeof service.setQuestion, 'function');
  assert.equal(typeof ctx.agents?.create, 'function', 'native agent factory must stay available');
  assert.equal(typeof ctx.agents?.resume, 'function');

  const tag = `rt${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const marker = `medgraph-runtime-safety-${tag}`;
  const s1Id = `${tag}-s1`;
  const s2Id = `${tag}-s2`;
  const s3Id = `${tag}-s3`;

  const assembly = () => ctx.systemPrompt.assemble({});
  const sectionText = (built) => (built.sections ?? [])
    .filter((s) => s.name.startsWith('medgraphMemory'))
    .map((s) => s.text)
    .join('\n');
  const evidenceText = (built) => (built.contexts ?? [])
    .filter((c) => c.name === 'medgraphMemory:evidence')
    .map((c) => c.text)
    .join('\n');

  const before = await assembly();
  assert.ok(!JSON.stringify(before).includes(marker), 'marker must not exist before ingestion');
  assert.equal(evidenceText(before), '', 'evidence context is empty without a pending question');
  const beforeCount = service.facts().length;

  service.addSession({
    sessionId: s1Id,
    date: '2030-01-12',
    subject: 'patient',
    turns: ['They kept me on valsartan 80 mg, one tablet a day.'],
    facts: [
      { type: 'medication_status', subject: 'patient', entity: 'valsartan', content: 'valsartan 80 mg daily', date: '2030-01-12', status: 'active', turn: 1 },
      { type: 'safety', subject: 'patient', entity: 'aspirin', content: `${marker} allergic to aspirin`, date: '2030-01-12', safetyKind: 'allergy', turn: 1 },
    ],
  });
  service.addSession({
    sessionId: s2Id,
    date: '2030-06-03',
    subject: 'patient',
    turns: ['My BP was still about 140/88, so the clinic raised my valsartan a little.'],
    facts: [
      { type: 'vital', subject: 'patient', entity: 'bp', content: 'BP 140/88', date: '2030-06-02', turn: 1 },
      { type: 'medication_status', subject: 'patient', entity: 'valsartan', content: 'valsartan raised to 160 mg daily', date: '2030-06-02', status: 'dose_changed', causes: [0], turn: 1 },
    ],
  });

  const after = await assembly();
  const profile = sectionText(after);
  assert.ok(profile.includes(marker), 'safety fact must appear in the assembled prompt section');
  assert.ok(profile.includes('Memory cutoff: 2030-06-03'), 'memory cutoff must reflect the latest ingested session');
  assert.ok(profile.indexOf('Safety (never trimmed):') >= 0);
  assert.ok(profile.indexOf('Safety (never trimmed):') < profile.indexOf(marker));
  assert.equal(evidenceText(after), '', 'evidence context must stay empty until a question is pending');
  assert.equal(service.facts().length, beforeCount + 4);

  service.setQuestion('What was the valsartan dose on 2030-03-01?');
  const withQuestion = await assembly();
  const evidence = evidenceText(withQuestion);
  assert.match(evidence, /\[matched\]/);
  assert.match(evidence, /\[anchor\]/);
  assert.match(evidence, /valsartan 80 mg daily/);
  assert.ok(evidence.includes('They kept me on valsartan 80 mg'), 'the L1 source window for the governing record must be assembled');
  assert.ok(!evidence.includes('valsartan raised to 160 mg daily'), 'a later dose must not be reported for an earlier question');

  const early = service.retrieve('What was the valsartan dose on 2030-03-01?');
  assert.equal(early.evidence.length, 1);
  assert.equal(early.evidence[0].anchor.content, 'valsartan 80 mg daily');
  const late = service.retrieve('What was the valsartan dose on 2030-07-01?');
  assert.equal(late.evidence.length, 1);
  assert.equal(late.evidence[0].anchor.content, 'valsartan raised to 160 mg daily');
  assert.equal(late.evidence[0].relation.content, 'valsartan 80 mg daily');

  const factsBeforeRepeat = service.facts().length;
  service.addSession({
    sessionId: s3Id,
    date: '2030-07-01',
    subject: 'patient',
    turns: ['Still on valsartan 160 mg daily.'],
    facts: [{ type: 'medication_status', subject: 'patient', entity: 'valsartan', content: 'valsartan 160 mg daily', date: '2030-07-01', status: 'dose_changed', turn: 1 }],
  });
  assert.equal(service.facts().length, factsBeforeRepeat, 'a repeated mention must not append a new record');
  const merged = service.facts().find((f) => f.content === 'valsartan raised to 160 mg daily');
  assert.ok(merged, 'the dose-change record must still exist after the repeated mention');
  assert.equal(merged.mentionCount, 2, 'the repeated mention must be counted on the governing record');
  assert.equal(merged.lastMentioned, '2030-07-01');

  service.setQuestion(null);
  assert.equal(evidenceText(await assembly()), '', 'clearing the question must clear the evidence context');

  assert.throws(() => service.setQuestion(''), TypeError);
  assert.throws(() => service.retrieve(''), TypeError);
  assert.throws(() => service.addSession({ date: '2030-01-01', facts: [] }), TypeError);
}