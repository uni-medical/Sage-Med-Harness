// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  embedText,
  cosineSimilarity,
  symptomKey,
  normalizeCase,
  createCaseStore,
  extractCaseFields,
  deriveCaseWriteBack,
  apply,
} from './index.mjs';

test('embedText is deterministic and dimension-stable', () => {
  const a = embedText('chest pain for two days');
  const b = embedText('chest pain for two days');
  assert.equal(a.length, 64);
  assert.deepEqual(a, b);
  const c = embedText('chest pain for two days', 8);
  assert.equal(c.length, 8);
});

test('embedText rejects non-string input', () => {
  assert.throws(() => embedText(42), TypeError);
  assert.throws(() => embedText('x', 0), RangeError);
});

test('cosineSimilarity known values', () => {
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(cosineSimilarity([1, 0], [-1, 0]), -1);
  assert.equal(cosineSimilarity([0, 0], [1, 1]), 0);
  assert.throws(() => cosineSimilarity([1], [1, 2]), RangeError);
  assert.throws(() => cosineSimilarity([1, NaN], [1, 1]), TypeError);
});

test('symptomKey truncates to 70 characters by default', () => {
  const long = 'a'.repeat(200);
  assert.equal(symptomKey(long).length, 70);
  assert.equal(symptomKey('  Chest   Pain  '), 'chest pain');
  assert.throws(() => symptomKey('x', 0), RangeError);
});

test('normalizeCase fills all 12 features and requires department', () => {
  const features = normalizeCase({
    age: 8,
    sex: 'female',
    chiefComplaint: 'constipation',
    symptoms: ['weight loss', 'constipation'],
    primaryDepartment: 'Pediatrics',
  });
  assert.equal(Object.keys(features).length, 12);
  assert.equal(features.age, '8');
  assert.equal(features.symptoms, 'weight loss, constipation');
  assert.equal(features.diagnosis, '');
  assert.throws(() => normalizeCase({ symptoms: 'x' }), /primaryDepartment/);
  assert.throws(() => normalizeCase(null), TypeError);
});

test('store partitions by department and ranks verified before pseudo', () => {
  const store = createCaseStore({ maxEntries: 10 });
  store.add(
    { primaryDepartment: 'Surgery', symptoms: 'right shoulder pain trauma', diagnosis: 'fracture' },
    { verified: false }
  );
  store.add(
    { primaryDepartment: 'Surgery', symptoms: 'right shoulder pain trauma', diagnosis: 'scapula fracture' },
    { verified: true }
  );
  store.add(
    { primaryDepartment: 'Pediatrics', symptoms: 'right shoulder pain trauma' },
    { verified: true }
  );
  const results = store.search('right shoulder pain trauma', {
    primaryDepartment: 'Surgery',
    topK: 3,
  });
  assert.equal(results.length, 2);
  assert.equal(results[0].verified, true);
  assert.equal(results[0].features.diagnosis, 'scapula fracture');
  assert.equal(results[1].verified, false);
});

test('store falls back to pseudo when verified are insufficient', () => {
  const store = createCaseStore({ maxEntries: 10 });
  store.add({ primaryDepartment: 'Surgery', symptoms: 'fracture' }, { verified: true });
  // The pseudo cases carry distinct diagnoses: identical records are rejected by
  // the dedupe rule, so the fallback assertion needs genuinely different cases.
  store.add(
    { primaryDepartment: 'Surgery', symptoms: 'fracture', diagnosis: 'pseudo fracture A' },
    { verified: false }
  );
  store.add(
    { primaryDepartment: 'Surgery', symptoms: 'fracture', diagnosis: 'pseudo fracture B' },
    { verified: false }
  );
  const results = store.search('fracture', { primaryDepartment: 'Surgery', topK: 3 });
  assert.equal(results.length, 3);
  assert.equal(results[0].verified, true);
  assert.equal(results.filter((r) => !r.verified).length, 2);
});

test('store deduplicates identical entries and evicts pseudo first', () => {
  const store = createCaseStore({ maxEntries: 2 });
  const c = { primaryDepartment: 'Surgery', symptoms: 'fracture' };
  assert.equal(store.add(c, { verified: true }).added, true);
  assert.equal(store.add(c, { verified: true }).added, false);
  store.add({ primaryDepartment: 'Surgery', symptoms: 'pain' }, { verified: false });
  store.add({ primaryDepartment: 'Surgery', symptoms: 'swelling' }, { verified: false });
  const stats = store.stats();
  assert.equal(stats.total, 2);
  assert.equal(stats.verified, 1);
  assert.equal(stats.pseudo, 1);
});

test('search rejects invalid topK and empty department yields nothing', () => {
  const store = createCaseStore();
  store.add({ primaryDepartment: 'Surgery', symptoms: 'x' }, { verified: true });
  assert.deepEqual(store.search('x', { primaryDepartment: 'Unknown' }), []);
  assert.throws(() => store.search('x', { primaryDepartment: 'Surgery', topK: 0 }), RangeError);
});

test('retrieved records are read-only projections of the stored case', () => {
  const store = createCaseStore();
  store.add(
    {
      primaryDepartment: 'Surgery',
      symptoms: 'right shoulder pain after a fall',
      diagnosis: 'clavicle fracture',
    },
    { verified: true }
  );
  const record = store.search('right shoulder pain', { primaryDepartment: 'Surgery', topK: 1 })[0];
  const sample = record.features;
  assert.equal(Object.keys(sample).length, 12);
  sample.diagnosis = 'TAMPERED-BY-CALLER';
  // every `features` read materializes its own copy, so the edit above is local
  assert.notEqual(record.features, sample);
  assert.equal(record.features.diagnosis, 'clavicle fracture');
  assert.equal(
    store.search('right shoulder pain', { primaryDepartment: 'Surgery', topK: 1 })[0].features.diagnosis,
    'clavicle fracture'
  );
});

test('extractCaseFields reads only named feature lines and ignores rendered context', () => {
  const fields = extractCaseFields(
    [
      'Case summary:',
      'primaryDepartment: AccEmergencyCardiology',
      'chiefComplaint: substernal chest pressure',
      'Symptoms: chest pressure after climbing stairs',
      'diagnosis: stable angina',
      '- treatmentPlan: beta blocker and cardiology follow-up',
      'MedCase-RAG memory (department=AccEmergencyCardiology, topK=3):',
      'Case 1 [verified, similarity=0.5]: chiefComplaint=substernal chest pressure; diagnosis=acute coronary syndrome',
    ].join('\n')
  );
  assert.equal(fields.primaryDepartment, 'AccEmergencyCardiology');
  assert.equal(fields.chiefComplaint, 'substernal chest pressure');
  assert.equal(fields.symptoms, 'chest pressure after climbing stairs');
  assert.equal(fields.diagnosis, 'stable angina');
  assert.equal(fields.treatmentPlan, 'beta blocker and cardiology follow-up');
  // `chiefComplaint=` / `diagnosis=` inside the rendered memory context must not win.
  assert.equal(Object.keys(fields).length, 5);
});

test('deriveCaseWriteBack prefers the user summary and needs a department', () => {
  const derived = deriveCaseWriteBack(
    'primaryDepartment: Surgery\nsymptoms: right shoulder pain trauma',
    'diagnosis: scapula fracture\ntreatmentPlan: surgery'
  );
  assert.ok(derived !== null);
  assert.equal(derived.primaryDepartment, 'Surgery');
  assert.equal(derived.diagnosis, 'scapula fracture');
  assert.equal(derived.symptoms, 'right shoulder pain trauma');
  assert.equal(deriveCaseWriteBack('symptoms: fracture', 'diagnosis: fracture'), null);
  assert.equal(deriveCaseWriteBack('primaryDepartment: Surgery', ''), null);
});

function makeFakeCtx() {
  const contexts = [];
  const listeners = [];
  const provided = new Map();
  return {
    systemPrompt: {
      context(spec) {
        contexts.push(spec);
      },
    },
    on(event, handler, options) {
      listeners.push({ event, handler, options });
    },
    provide(key, value) {
      provided.set(key, value);
    },
    _contexts: contexts,
    _listeners: listeners,
    _provided: provided,
  };
}

test('apply registers a dynamic context that reflects store updates', () => {
  const ctx = makeFakeCtx();
  const service = apply(ctx, { topK: 2 });
  assert.equal(ctx._contexts.length, 1);
  assert.equal(ctx._contexts[0].name, 'medcaseRagMemory.retrievedCases');
  assert.equal(typeof ctx._contexts[0].text, 'function');
  const before = ctx._contexts[0].text();
  assert.match(before, /no department selected/);
  service.addVerifiedCase({
    primaryDepartment: 'Surgery',
    symptoms: 'right shoulder pain trauma',
    diagnosis: 'fracture',
  });
  service.setQuery({ primaryDepartment: 'Surgery', queryText: 'right shoulder pain trauma' });
  const after = ctx._contexts[0].text();
  assert.match(after, /department=Surgery/);
  assert.match(after, /verified/);
  assert.match(after, /fracture/);
  assert.notEqual(before, after);
});

test('apply writes the completed case back on a real turn/end sequence', () => {
  const ctx = makeFakeCtx();
  const service = apply(ctx, {});
  const listener = ctx._listeners.find((l) => l.event === 'session/event');
  assert.ok(listener);
  assert.equal(listener.options && listener.options.global, true, 'turn observation must be global');

  const session = { id: 'session-1' };
  const turn = (userText, assistantText) => {
    listener.handler(session, { type: 'turn/start', data: { turn: 1 } });
    listener.handler(session, {
      type: 'user/message',
      data: { role: 'user', content: [{ type: 'text', text: userText }] },
    });
    listener.handler(session, {
      type: 'assistant/message',
      data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: assistantText }] } },
    });
    listener.handler(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  };

  const summary = [
    'Case summary:',
    'primaryDepartment: Surgery',
    'symptoms: right shoulder pain trauma',
    'diagnosis: scapula fracture',
    'treatmentPlan: surgery',
  ].join('\n');
  turn(summary, '已记录该病例。');

  const stats = service.stats();
  assert.equal(stats.pseudo, 1, 'the completed case is stored as pseudo data');
  assert.equal(stats.verified, 0, 'write-back never upgrades a case to verified');
  const retrieved = service.search('right shoulder pain trauma', 'Surgery');
  assert.equal(retrieved.length, 1);
  assert.equal(retrieved[0].features.diagnosis, 'scapula fracture');
  assert.equal(retrieved[0].verified, false);

  // replaying the same turn must deduplicate instead of growing the library
  turn(summary, '同上。');
  assert.equal(service.stats().total, 1, 'identical write-backs are deduplicated');

  // a turn without a primary department completes no case
  turn('symptoms: headache\ndiagnosis: migraine', '好的。');
  assert.equal(service.stats().total, 1, 'turns without a department are ignored');

  // the removed non-existent payload field must not fabricate a case
  listener.handler(session, {
    type: 'turn/end',
    data: { turn: 2, reason: { kind: 'completed' }, completedCase: { primaryDepartment: 'Surgery', symptoms: 'phantom', diagnosis: 'phantom' } },
  });
  assert.equal(service.stats().total, 1, 'turn/end must not read a completedCase payload');
});

test('apply rejects a ctx without systemPrompt.context', () => {
  assert.throws(() => apply({}, {}), /systemPrompt\.context/);
});

/** Resolve the plugin service from a real DSH ctx without assuming one accessor shape. */
function readService(ctx) {
  if (ctx && typeof ctx.reflect === 'object' && ctx.reflect !== null && typeof ctx.reflect.get === 'function') {
    try {
      const viaReflect = ctx.reflect.get('medcaseRagMemory');
      if (viaReflect) return viaReflect;
    } catch {
      // fall through to the other accessors
    }
  }
  if (ctx && ctx.services && ctx.services.medcaseRagMemory) return ctx.services.medcaseRagMemory;
  if (ctx && typeof ctx.get === 'function') {
    try {
      const viaGet = ctx.get('medcaseRagMemory');
      if (viaGet) return viaGet;
    } catch {
      // ignore
    }
  }
  return undefined;
}

function occurrences(text, needle) {
  if (typeof text !== 'string' || needle === '') return 0;
  return text.split(needle).length - 1;
}

export async function runtimeCheck(ctx, assert, options = {}) {
  // The native profile self-check calls this without options; the independent
  // phase supplies the declared role. Accept both real conventions.
  if (options && options.role !== undefined) {
    assert.equal(options.role, 'contextMemory', 'the entry declares the contextMemory role');
  }
  assert.ok(ctx && ctx.systemPrompt, 'real DSH ctx with systemPrompt is required');
  assert.equal(typeof ctx.systemPrompt.assemble, 'function', 'assemble must exist');

  const service = readService(ctx);
  assert.ok(service, 'medcaseRagMemory service must be provided by the installed plugin');
  for (const method of ['setQuery', 'search', 'stats', 'lastResults', 'addVerifiedCase', 'addPseudoCase']) {
    assert.equal(typeof service[method], 'function', `service.${method} must be callable`);
  }

  const assembledBefore = await ctx.systemPrompt.assemble({});
  const contextsBefore = assembledBefore.contexts || [];
  const prefixedBefore = contextsBefore.filter((entry) => /medcaserag/i.test(String(entry.name)));
  assert.equal(prefixedBefore.length, 1, 'exactly one memory context is registered on the real host');
  assert.ok(
    !JSON.stringify(prefixedBefore).includes('scapula fracture'),
    'no case content is rendered before a query selects a department'
  );

  const baseline = service.stats();
  assert.equal(
    service.addVerifiedCase({
      primaryDepartment: 'Surgery',
      symptoms: 'right shoulder pain trauma',
      chiefComplaint: 'right shoulder pain',
      diagnosis: 'scapula fracture',
      treatmentPlan: 'surgery',
    }).added,
    true,
    'a verified case is accepted by the real host service'
  );
  assert.equal(
    service.addPseudoCase({
      primaryDepartment: 'Surgery',
      symptoms: 'right shoulder pain trauma',
      diagnosis: 'pseudo fracture, unverified hypothesis',
    }).added,
    true,
    'a pseudo case is accepted by the real host service'
  );
  const seeded = service.stats();
  assert.equal(seeded.verified - baseline.verified, 1);
  assert.equal(seeded.pseudo - baseline.pseudo, 1);

  service.setQuery({ primaryDepartment: 'Surgery', queryText: 'right shoulder pain trauma' });
  const assembled = await ctx.systemPrompt.assemble({});
  const contexts = assembled.contexts || [];
  const prefixed = contexts.filter((entry) => /medcaserag/i.test(String(entry.name)));
  assert.equal(prefixed.length, 1, 'one memory context renders per assemble');
  const text = prefixed[0].text;
  assert.ok(typeof text === 'string');
  assert.match(text, /department=Surgery/);
  assert.match(text, /verified/);
  assert.equal(occurrences(text, 'scapula fracture'), 1, 'the verified case renders exactly once');
  assert.equal(occurrences(text, 'pseudo fracture, unverified hypothesis'), 1);
  assert.ok(
    text.indexOf('scapula fracture') < text.indexOf('pseudo fracture, unverified hypothesis'),
    'verified data ranks before pseudo data'
  );
  assert.notEqual(JSON.stringify(contexts), JSON.stringify(contextsBefore));

  const results = service.search('right shoulder pain trauma', 'Surgery');
  assert.equal(results.length, 2);
  assert.equal(results[0].verified, true);
  assert.equal(results[0].features.diagnosis, 'scapula fracture');
  assert.deepEqual(service.lastResults().map((r) => r.id), results.map((r) => r.id));

  assert.deepEqual(service.search('right shoulder pain trauma', 'UnknownDepartment'), []);
  assert.throws(() => service.setQuery({ primaryDepartment: 123 }), TypeError);
  assert.throws(() => service.addVerifiedCase({ symptoms: 'no department' }), /primaryDepartment/);

  // The write-back path is driven by real turn text, never by a payload field.
  const derived = deriveCaseWriteBack(
    'primaryDepartment: Surgery\nsymptoms: right shoulder pain trauma\ndiagnosis: scapula fracture',
    ''
  );
  assert.ok(derived && derived.primaryDepartment === 'Surgery', 'turn text yields a writable case');
  assert.equal(deriveCaseWriteBack('symptoms: right shoulder pain trauma', ''), null);
}